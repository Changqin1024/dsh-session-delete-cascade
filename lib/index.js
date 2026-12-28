/**
 * Host half of the delete-session bundle.
 *
 * The client reaches this half through an ordinary HTTP route registered on the
 * Connection (`ctx.connection.fetch.register`), not through a Typert Remote
 * namespace. That is a deliberate choice, and it is the pattern the rest of the
 * DSH plugin ecosystem uses:
 *
 *  - A `ctx.remote.<namespace>` can only be mounted from a generated Typert
 *    contribution. `@deepseek-ai/dsh-api-remotes` mounts a fixed allowlist, and
 *    `ctx.remote.$mount()` refuses any descriptor whose codecs are not
 *    `mode: 'strict'`. A hand-written bundle can author that shape, but it then
 *    depends on a generated-artifact contract for a single method.
 *  - `ctx.connection.fetch.register` is a first-class shipped API
 *    (`ConnectionFetchRoute`: `path`, `methods`, `requestBody`, `fetch`). The
 *    Connection already authenticates the browser with a signed cookie, so the
 *    route needs no authorization code of its own.
 *
 * The route is registered as an effect, so it disappears with the plugin.
 *
 * The removal runs in an order that keeps every projection consistent:
 *
 *  1. collect the session's derived lineage (the session plus every
 *     `origin: 'subagent'` or `origin: 'side'` descendant, transitively — the
 *     same deletion set DSH itself computes since 0.4.0);
 *  2. refuse while ANY session in that lineage still has running work — a live
 *     turn, a running subagent, an owned job, an active reminder — the same
 *     admission the archive path uses, so the caller sees the same activity
 *     list and can stop it first;
 *  3. dispose each live agent in the lineage, deepest first, which drains the
 *     loops and closes their persistence write handles;
 *  4. drop each projection-cache row;
 *  5. remove the stored history. On DSH 0.4.0+ this goes through the
 *     registry's official `deleteSession()`: it reserves each member's log,
 *     deletes the stored history descendants-first, drops the members from the
 *     registry header index and the workspace accounting, and announces
 *     `workspace/session-deleted`. `deleteSession()` expects every writer to be
 *     gone, which step 3 has already arranged. On older DSH — which has no such
 *     API — the JSONL log directories are removed directly instead;
 *  6. drop each member the official call did not report (or every member on
 *     older DSH) from the workspace accounting: every workspace's `sessionIds`,
 *     plus the registry-global archive and pin sets.
 *
 * Lineage follows the durable header fields through `subagent` and `side`
 * origins only: a fork or a rewind of a deleted session is an independent
 * conversation and survives, exactly as DSH's deletion-set rule says.
 *
 * The live teardown and the projection-cache clear are individually fail-soft
 * (logged, not thrown) so one stubborn derived store cannot keep the log from
 * being removed. On the official path `deleteSession()` itself reports failure
 * by rejecting; that rejection reaches the route and the caller can retry.
 */

import { rm } from 'node:fs/promises'
import { dirname } from 'node:path'

/** The route the browser half calls. */
const DELETE_PATH = '/api/session-delete.delete'

/** Services this plugin coordinates across. */
const inject = ['agents', 'sessionPersistence', 'workspaceRegistry', 'connection']

/** A JSON response that is never cached. */
const json = (value, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } })

/**
 * Whether one value is usable as a session id: a non-empty, bounded string.
 * @param value - the candidate value.
 * @returns whether it can be treated as a session id.
 */
const isSessionId = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= 512

/** Everything one session owns on disk and in derived stores. */
class SessionDeleteCommands {
  ctx

  /** @param ctx - Host context carrying the registries this plugin coordinates. */
  constructor(ctx) {
    this.ctx = ctx
  }

  /**
   * Delete one session and all of its derived state, including its
   * subagent and side-conversation lineage.
   * @param sessionId - the root session identity.
   * @returns the root identity and every session that was deleted with it.
   */
  async delete(sessionId) {
    const registry = this.ctx.workspaceRegistry
    // DSH 0.4.0 added the official permanent-deletion API. Feature-detect it:
    // older runtimes keep the manual flow below.
    const official = typeof registry?.deleteSession === 'function'

    // 1. Collect the lineage: the session plus every derived descendant
    //    (subagent and side-conversation origins).
    const lineage = await this.collectLineage(sessionId)

    // 2. Refuse while ANY session in the lineage has running work. The
    //    registry's providers answer the `turn`, `subagent`, `job`, and
    //    `schedule` families themselves; asking them once per session costs
    //    one waterfall each, and a refusal names every offending id so the
    //    caller can stop them all at once.
    const active = []
    for (const id of lineage) {
      const activity = await this.ctx.waterfall(
        'workspace/session-activity',
        { sessionId: id },
        () => Promise.resolve([])
      )
      if (activity.length > 0) active.push({ sessionId: id, activity })
    }
    if (active.length > 0) {
      throw failed(
        'session/delete-active',
        `session "${sessionId}" still has running work in its lineage; stop it before deleting`,
        { sessionId, active }
      )
    }

    // 3. Resolve every header before anything is removed: the persistence
    //    `locate` needs each header's `cwd` to name its log directory.
    const headers = new Map()
    for (const id of lineage) headers.set(id, await this.readHeader(id))

    // 4. Check the official path's preconditions BEFORE touching any live
    //    session: an unsupported backend or a subagent root must be refused
    //    without tearing the conversation down first.
    if (official) {
      const persistence = this.ctx.sessionPersistence
      let capabilities
      try {
        capabilities = persistence?.capabilities?.()
      } catch {
        capabilities = undefined
      }
      if (capabilities !== undefined && capabilities?.delete !== true) {
        throw failed(
          'session/delete-unsupported',
          `session "${sessionId}": the session persistence backend does not support deletion`,
          { sessionId }
        )
      }
      const root = headers.get(sessionId)
      if (
        root.origin === 'subagent' &&
        root.parentSession !== undefined &&
        await this.hasSession(root.parentSession)
      ) {
        throw failed(
          'session/delete-origin',
          `session "${sessionId}" is a subagent; delete it together with the session that created it`,
          { sessionId }
        )
      }
    }

    // 5. Take each live session out of the runtime entirely, deepest first, so
    //    no settlement can arrive after the parent's log is gone.
    //
    //    This step is what keeps a deleted-but-open session from lingering as a
    //    phantom row: DSH's session list merges every LIVE session with the
    //    persisted ones, so deleting the log alone leaves an open conversation
    //    listed — and, once it is also detached from workspace accounting, it
    //    shows up under "Ungrouped". Closing the conversation in the UI does not
    //    help either: the browser half only tears down its own event stream and
    //    never asks the Host to release the session.
    for (const id of [...lineage].reverse()) {
      await this.releaseLive(id)
    }

    // 6. Drop the projection-cache rows. The domain table is in-memory state
    //    shared with every reader, so each delete takes effect synchronously.
    try {
      const cache = this.ctx.get('sessionProjectionCache')
      if (cache !== undefined) {
        const table = cache.requireTable()
        for (const id of lineage) await table.delete(id)
      }
    } catch (error) {
      this.ctx.logger.warn(
        `session-delete: clearing the projection cache for the "${sessionId}" lineage failed: ${String(error)}`
      )
    }

    //    After the teardown, a root persistence never knew has no stored
    //    history for the official deletion to consume: a brand-new, never
    //    materialized session may have been listed only as pending until its
    //    data closed. Ask persistence again now, and just clean the registry
    //    references below when it is gone.
    const persistedRoot = official && await this.hasStoredSession(sessionId)

    // 7. Remove the stored history. On DSH 0.4.0+ this is the official
    //    permanent deletion, which holds every member's write reservation and
    //    cleans the registry's header index as well as the files. The official
    //    call is authoritative: it rejects on failure instead of being
    //    swallowed here. On older DSH, delete each JSONL directory directly;
    //    `locate` names the current generation's file, the session directory
    //    is its parent.
    let officiallyRemoved
    if (official && persistedRoot) {
      try {
        officiallyRemoved = await registry.deleteSession(sessionId)
      } catch (error) {
        // Another process (or the closing of a pending root) may have removed
        // the last stored reference after the teardown. The goal is reached;
        // still clean any workspace accounting the official call never forgot.
        if (error?.name !== 'WorkspaceUnknownSessionError') throw error
      }
    } else if (!official) {
      for (const id of lineage) {
        try {
          const logPath = this.ctx.sessionPersistence.locate(headers.get(id)).path
          await rm(dirname(logPath), { recursive: true, force: true })
        } catch (error) {
          this.ctx.logger.warn(
            `session-delete: removing the log directory for "${id}" failed: ${String(error)}`
          )
        }
      }
    }

    // 8. Drop each session from the workspace accounting. The official call
    //    already forgot every member it reported; only members it never saw
    //    (or the whole lineage on older DSH) are cleaned here.
    const forgotten = new Set(Array.isArray(officiallyRemoved) ? officiallyRemoved : [])
    for (const id of lineage) {
      if (forgotten.has(id)) continue
      await this.forgetWorkspace(id)
    }

    return { sessionId, deletedSessionIds: lineage }
  }

  /**
   * Remove one session from every workspace account and from the global
   * archive and pin sets. Used on older DSH and for members the official
   * deletion never reported. Each step is fail-soft and logged.
   * @param sessionId - the session to forget.
   */
  async forgetWorkspace(sessionId) {
    const registry = this.ctx.workspaceRegistry
    for (const entity of [...registry.entities.values()]) {
      if (!entity.record.sessionIds.includes(sessionId)) continue
      try {
        await entity.detachSession(sessionId)
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: detaching "${sessionId}" from workspace "${entity.id}" failed: ${String(error)}`
        )
      }
    }
    if (registry.archivedSessionIds.includes(sessionId)) {
      await registry.unarchiveSession(sessionId).catch((error) => {
        this.ctx.logger.warn(`session-delete: unarchiving "${sessionId}" failed: ${String(error)}`)
      })
    }
    if (registry.pinnedSessionIds.includes(sessionId)) {
      await registry.unpinSession(sessionId).catch((error) => {
        this.ctx.logger.warn(`session-delete: unpinning "${sessionId}" failed: ${String(error)}`)
      })
    }
  }

  /**
   * Whether a session is known to the live store or to persistence (including
   * a pending, not-yet-materialized session).
   * @param sessionId - session identity.
   * @returns whether the session exists.
   */
  async hasSession(sessionId) {
    if (this.ctx.get('sessions')?.get?.(sessionId) !== undefined) return true
    return this.hasStoredSession(sessionId)
  }

  /**
   * Whether persistence lists the session (a pending in-process session
   * counts) so the official deletion can see it.
   * @param sessionId - session identity.
   * @returns whether persistence knows the session.
   */
  async hasStoredSession(sessionId) {
    const snapshots = await this.ctx.sessionPersistence.list()
    return snapshots.some((snapshot) => snapshot.header.id === sessionId)
  }

  /**
   * Take one session out of the runtime, so it stops being listed and stops
   * publishing. A session that was opened during this app run is LIVE: DSH
   * promotes it on first history read, keeps it in the session store, and never
   * evicts it, and the persisted-session deletion alone would leave it visible.
   *
   * DSH publishes no per-session removal API, so this reproduces the steps the
   * Agent factory's own teardown takes, in its own order:
   *
   *   1. `cancel({ kind: 'disposed' })` — the same cause the factory uses;
   *   2. `whenIdle()` — let the loop drain;
   *   3. `scope.dispose()` — unwind the agent-scoped registrations;
   *   4. close the persistence write handle — this is what releases the session
   *      directory's kernel write lock, so the log directory is removable
   *      afterwards. DSH 0.2.1 added this as its own teardown step; without it
   *      the directory can stay locked on Windows and the delete silently leaves
   *      the log behind;
   *   5. remove the agent registration;
   *   6. remove the session registration, which emits `session/disposed` and is
   *      what the Session Controller forwards to the browser as
   *      `api-session/removed`, so the row leaves the sidebar immediately.
   *
   * Every step is feature-detected and idempotent, and each is independently
   * contained: a partially live session still gets its durable data removed by
   * the caller. What this cannot reach is the factory's internal abort signal
   * and its ownership bookkeeping; both are reclaimed when the owning fiber
   * unloads (app restart), and the store removals here are identity-checked, so
   * the factory's later teardown of the same agent is a no-op rather than a
   * double removal.
   * @param sessionId - the session to take out of the runtime.
   */
  async releaseLive(sessionId) {
    const agents = this.ctx.get('agents')
    const sessions = this.ctx.get('sessions')

    const agent = agents?.get(sessionId)
    if (agent !== undefined) {
      try {
        agent.cancel({ kind: 'disposed' })
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: cancelling the live agent for "${sessionId}" failed: ${String(error)}`
        )
      }
      try {
        await agent.whenIdle?.()
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: waiting for the live agent "${sessionId}" to go idle failed: ${String(error)}`
        )
      }
      try {
        await agent.scope?.dispose?.()
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: disposing the agent scope for "${sessionId}" failed: ${String(error)}`
        )
      }
      await this.closeWriteHandle(sessionId)
      try {
        const entry = agents.store?.get?.(sessionId)
        if (entry === undefined) {
          this.ctx.logger.warn(
            `session-delete: could not unregister the live agent "${sessionId}" — the agent store no longer exposes its entry; the registration will be reclaimed when the app restarts`
          )
        } else if (typeof entry.detach === 'function') {
          // Older registries stored the detach closure on the entry.
          entry.detach()
        } else if (typeof agents.detachEntered === 'function') {
          // AgentRegistry.enter() returns the detach closure; the entry itself
          // has no `detach` method. detachEntered(entry) is the identity-checked
          // removal that closure performs, so call it the same way the closure
          // would: announce() defers removal while a creation dispatch is live.
          if (entry.announcing === true) entry.detachRequested = true
          else agents.detachEntered(entry)
        } else {
          this.ctx.logger.warn(
            `session-delete: could not unregister the live agent "${sessionId}" — neither the entry nor the agent registry exposes a detach path; the registration will be reclaimed when the app restarts`
          )
        }
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: unregistering the agent for "${sessionId}" failed: ${String(error)}`
        )
      }
    } else {
      // No live agent, but a persistence writer may still be open for this
      // member (for example a partially released live session). The official
      // deletion reservation refuses while any writer holds the id, so close
      // it here too.
      await this.closeWriteHandle(sessionId)
    }

    if (sessions?.get?.(sessionId) !== undefined) {
      try {
        const entry = sessions.store?.get?.(sessionId)
        if (entry === undefined) {
          // This is the regression that would recreate the phantom row: the
          // session stays live, so the list keeps merging it and, once the
          // workspace accounting below drops it, it lands under "Ungrouped".
          this.ctx.logger.warn(
            `session-delete: could not unregister the live session "${sessionId}" — the session store no longer exposes its entry, so it may keep appearing in the sidebar until the app restarts`
          )
        } else {
          entry.detach?.()
        }
      } catch (error) {
        this.ctx.logger.warn(
          `session-delete: unregistering the session "${sessionId}" failed: ${String(error)}`
        )
      }
    }
  }

  /**
   * Close one session's persistence write handle, if it holds one.
   *
   * The handle owns the session directory's kernel write lock and the buffered
   * writer chain. `close()` drains the buffer, releases that lock, and frees the
   * in-process write claim; deleting the log directory before this leaves the
   * lock descriptor open, which on Windows keeps the directory from being
   * removed and silently strands the log — the exact thing this plugin exists to
   * delete.
   *
   * The handle lives in the JSONL backend's write-handle map, keyed by session
   * id. Both it and the backend are private to `@deepseek-ai/dsh-session-persistence-jsonl`,
   * so every hop is feature-detected: a backend without this shape (a different
   * persistence package, or a future rearrangement) simply skips the step and
   * lets the caller's deletion report whatever the filesystem says.
   * @param sessionId - the session whose write handle is closed.
   */
  async closeWriteHandle(sessionId) {
    let handle
    try {
      handle = this.ctx.sessionPersistence?.tracker?.writers?.get?.(sessionId)
    } catch (error) {
      this.ctx.logger.warn(
        `session-delete: could not reach the persistence write handle for "${sessionId}": ${String(error)}`
      )
      return
    }
    if (handle === undefined || handle === null) return
    if (typeof handle.close !== 'function') {
      this.ctx.logger.warn(
        `session-delete: the persistence write handle for "${sessionId}" exposes no close(); the log directory may stay locked`
      )
      return
    }
    try {
      await handle.close()
    } catch (error) {
      this.ctx.logger.warn(
        `session-delete: closing the persistence write handle for "${sessionId}" failed: ${String(error)}`
      )
    }
  }

  /**
   * Collect the session plus every derived descendant, in stable pre-order.
   *
   * Lineage is read from the durable headers, not from the live Subagent
   * runtime's catalog projection, so a lineage is still complete when an
   * intermediate session is unreadable or its catalog was never registered.
   * Only `origin: 'subagent'` and `origin: 'side'` children count: a fork or a
   * rewind is an independent conversation and survives, exactly as DSH's own
   * deletion set rules.
   * @param sessionId - the root session identity.
   * @returns the lineage's session ids.
   */
  async collectLineage(sessionId) {
    const childrenOf = await this.childrenByParent()
    const lineage = [sessionId]
    const visited = new Set([sessionId])
    const queue = [sessionId]
    while (queue.length > 0) {
      const current = queue.shift()
      for (const child of childrenOf.get(current) ?? []) {
        if (visited.has(child)) continue
        visited.add(child)
        lineage.push(child)
        queue.push(child)
      }
    }
    return lineage
  }

  /**
   * Build the derived-child map from every durable and live header.
   * @returns each parent session id mapped to its subagent and side children.
   */
  async childrenByParent() {
    const childrenOf = new Map()
    for (const header of await this.listHeaders()) {
      if (header.origin !== 'subagent' && header.origin !== 'side') continue
      if (header.parentSession === undefined) continue
      const siblings = childrenOf.get(header.parentSession)
      if (siblings === undefined) childrenOf.set(header.parentSession, [header.id])
      else siblings.push(header.id)
    }
    return childrenOf
  }

  /**
   * Every session header this process can see: the durable listing plus the
   * live store, so a lineage that includes an unmaterialized session is still
   * complete.
   * @returns the headers, live entries preferred over stored snapshots.
   */
  async listHeaders() {
    const headers = []
    const seen = new Set()
    for (const session of this.ctx.get('sessions')?.list() ?? []) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      headers.push(session.header)
    }
    for (const snapshot of await this.ctx.sessionPersistence.list()) {
      if (seen.has(snapshot.header.id)) continue
      seen.add(snapshot.header.id)
      headers.push(snapshot.header)
    }
    return headers
  }

  /**
   * Read one session header from the live store or the durable listing, so the
   * project directory that owns its log can be resolved.
   * @param sessionId - session identity.
   * @returns the session header.
   */
  async readHeader(sessionId) {
    const live = this.ctx.get('sessions')?.get(sessionId)
    if (live !== undefined) return live.header
    const snapshots = await this.ctx.sessionPersistence.list()
    const header = snapshots.find((snapshot) => snapshot.header.id === sessionId)?.header
    if (header === undefined) {
      throw failed('session/not-found', `session "${sessionId}" is not live and has no stored log`, {
        sessionId
      })
    }
    return header
  }
}

/**
 * Build a tagged failure the route turns into a status code and a JSON body.
 * @param code - stable failure code.
 * @param message - the human diagnostic.
 * @param details - structured payload for the caller.
 * @returns the tagged error.
 */
function failed(code, message, details) {
  const error = new Error(message)
  error.code = code
  error.details = details
  return error
}

/** The HTTP status one failure code maps to. */
const STATUS_OF = {
  'session/not-found': 404,
  'session/delete-active': 409,
  'session/delete-origin': 409,
  'session/delete-unsupported': 409,
  'session/delete-busy': 409
}

/**
 * The official `workspaceRegistry.deleteSession()` errors are plain named
 * classes (no `code`), so recognize them by the stable class name.
 */
const OFFICIAL_FAILURE_CODES = {
  WorkspaceUnknownSessionError: 'session/not-found',
  WorkspaceSessionDeleteOriginError: 'session/delete-origin',
  WorkspaceSessionDeleteUnsupportedError: 'session/delete-unsupported',
  WorkspaceSessionReleaseTimeoutError: 'session/delete-busy',
  SessionAlreadyOwnedError: 'session/delete-busy',
  WorkspaceSessionDeleteFailedError: 'session/delete-failed'
}

/**
 * Turn any failure thrown by the delete flow into a stable code the client
 * localizes. Our own refusals already carry a `session/*` code; official
 * errors are matched by name, and persistence's deletion-unsupported
 * HarnessError by its code.
 * @param error - the thrown value.
 * @returns the stable failure code.
 */
function failureCodeOf(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('session/')) return error.code
  if (error?.code === 'SESSION_DELETE_UNSUPPORTED') return 'session/delete-unsupported'
  if (typeof error?.name === 'string' && Object.hasOwn(OFFICIAL_FAILURE_CODES, error.name)) {
    return OFFICIAL_FAILURE_CODES[error.name]
  }
  return 'session/delete-failed'
}

/**
 * Register the delete route on the Connection.
 * @param ctx - Host context.
 */
export function apply(ctx) {
  const commands = new SessionDeleteCommands(ctx)

  ctx.effect(() => ctx.connection.fetch.register({
    path: DELETE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      let body
      try {
        body = await request.json()
      } catch {
        return json({ error: 'bad request' }, 400)
      }
      const sessionId = body?.sessionId
      if (!isSessionId(sessionId)) return json({ error: 'bad request' }, 400)
      try {
        return json(await commands.delete(sessionId))
      } catch (error) {
        const code = failureCodeOf(error)
        ctx.logger.warn(`session-delete: deleting "${sessionId}" failed: ${String(error)}`)
        return json(
          {
            error: code,
            message: error instanceof Error ? error.message : String(error),
            ...(error?.details === undefined ? {} : { details: error.details })
          },
          STATUS_OF[code] ?? 500
        )
      }
    }
  }), 'session-delete: delete route')
}

export { SessionDeleteCommands, DELETE_PATH, inject }
