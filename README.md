# dsh-session-delete-cascade

**给 DeepSeek Harness 补上「删除会话」：点会话旁的 `⋯` → 删除，连子代理与侧边对话一起清干净。**

npm 包名与仓库名都是 `dsh-session-delete-cascade`。

DeepSeek Harness 的界面一直只有归档、没有删除入口——会话只能隐藏，日志会一直堆在磁盘上。DSH `0.4.0-rc.1` 起在服务层提供了官方永久删除接口 `workspaceRegistry.deleteSession()`（但尚未接到界面或 Remote），这个插件在侧栏补上删除入口：**0.4.0+ 走官方接口**，较早的 DSH 回退到插件自己的清理流程。它是一个可随时卸载的 bundle，不动官方任何代码。

---

## 功能

- **侧栏菜单项**：会话行的 `⋯` 菜单里新增「删除会话」（危险色，带图标）
- **确认弹窗**：删之前告诉你到底会删掉什么，并**列出将被连带删除的派生会话（子代理 / 侧边对话）**
- **递归删除**：连同该会话的全部子代理与侧边对话后代（逐层），fork 与 rewind 会话不受影响
- **彻底清理**：对话日志、投影缓存、搜索索引、工作区记账，一处不留
- **安全护栏**：有任务在跑时拒绝删除并指明是哪个会话，不会删一半

## 安装

包已发布到 npm：**<https://www.npmjs.com/package/dsh-session-delete-cascade>**

### 桌面端（DeepSeek Harness App）

**设置 → 插件 → 添加插件**，输入包名：

```
dsh-session-delete-cascade
```

也可以直接粘贴仓库地址 `https://github.com/Changqin1024/dsh-session-delete-cascade`。

装完**完全退出并重开 App**，侧栏会话的 `⋯` 菜单里就会出现「删除会话」。

> ⚠️ **桌面端的 profile 不能用 CLI 安装。** DSH 对 `desktop` profile 做了排他保护：
> `error: profile "desktop" is managed exclusively by the Electron application`。
> 桌面端请走上面的「设置 → 插件」。

### Web / CLI profile

```sh
dsh plugin --profile <profile> add dsh-session-delete-cascade
```

例如 `dsh plugin --profile web add dsh-session-delete-cascade`。装完重启该 profile。

从 GitHub 安装也可以（npm 之外的备选路径，会锁定到具体 commit）：

```sh
dsh plugin --profile <profile> add github:Changqin1024/dsh-session-delete-cascade
```

### 卸载

桌面端：**设置 → 插件**，找到本插件点卸载。

CLI：`dsh plugin --profile <profile> remove dsh-session-delete-cascade`。

### 版本说明

`engines.dsh` 声明为 `>=0.2.1-rc.2`，已在 DSH `0.2.1-rc.2` 到 `0.4.0-rc.1` 上验证通过。

## 删除范围

在弹窗里点确认后，以下内容会被移除（针对目标会话**及其派生血缘：子代理与侧边对话**）：

| 内容 | 位置 | 处理方式 |
|---|---|---|
| 对话历史 | `~/.dsh/sessions/<项目>/<会话ID>/`（append-only JSONL 日志） | DSH `0.4.0+`：由官方 `deleteSession()` 取得写预留后删除；旧版 DSH：插件关闭写句柄后逐目录删除 |
| 投影缓存（空会话标记、最后提问时间、标题等） | `session_projcache` 存储域 | 由插件逐行删除（官方删除不处理它） |
| 搜索索引行 | 会话搜索 SQLite 索引 | 日志消失后自动对账清除（索引观测的是持久化列表） |
| 工作区记账 | registry header 索引、每个工作区记录的 `sessionIds`，以及全局归档集、置顶集 | DSH `0.4.0+`：官方删除一并移除；旧版 DSH：插件逐项移除 |

**不删的东西**：按会话 ID 无法寻址的缓存，例如附件请求图缓存（`~/.dsh/cache/attachments/request-images/`）。清它需要先读日志拿内容哈希，代价不成比例；会话删掉后它也不会再出现在任何界面，后续按需重新生成。

## 血缘规则：什么算「派生会话」

**子代理**（`origin: 'subagent'`）与**侧边对话**（`origin: 'side'`）会被递归删除，包括它们的后代（子代理的子代理、侧边对话的侧边对话等）。

**fork 与 rewind 不算派生会话。** 它们虽然带 `parentSession` 字段，但 origin 不是 `subagent` 或 `side`，是独立对话，**会保留**。这条规则与 DSH `0.4.0` 的官方删除集合规则一致。

- **子代理不能单独作为删除入口**：创建它的父会话仍然存在时，官方接口会拒绝删除子代理（插件返回 `session/delete-origin`），请去删父会话，让它随父会话一起删。较早 DSH 的手工回退没有这条限制。
- 弹窗会预览血缘：按标题列出派生会话及数量。预览来自浏览器侧的会话列表投影，只作提示；Host 会从持久化与 live header 重新计算，以它为准
- toast 会汇报连带删除了几个
- 以侧边对话为删除根时，只删它自己的子树；它的父会话和兄弟会话不动

## 执行顺序与安全

删除严格按以下顺序，保证任何中间状态都不是撕裂的：

1. **收集血缘** — 从持久化 header 与 live session header 的并集读，沿 `parentSession` 递归 `origin` 为 `subagent` 或 `side` 的后代（广度优先，根在前）。不依赖运行时的 Subagent catalog。
2. **预检官方路径的前提**（仅 0.4.0+，此时还没动任何运行时）— 持久化后端必须有 `capabilities().delete === true`（SQLite 后端是 `false`，会以 `session/delete-unsupported` 拒绝）；根会话不能是创建者仍存在的子代理（`session/delete-origin`）。
3. **拒绝检查** — 只要血缘里**任何一个**会话还有工作在跑（进行中的回合、运行中的子代理、后台任务、定时提醒），就以 `session/delete-active` 拒绝，并在详情里列出**每一个**出问题的会话 ID 和它的活动类型。拒绝时不会删除任何东西。
4. **释放 live 状态** — 深度优先（先子后父）。对每个 `agents.get(id)` 仍存在的会话依次：`cancel({ kind: 'disposed' })` → `whenIdle()` → `scope.dispose()` → 关闭持久化写句柄（`tracker.writers` 中的 `handle.close()`，释放内核写锁）→ `agents.detachEntered(entry)` → `sessions.store` 条目 `detach()`（发出 `session/disposed`，浏览器立即移除该行）。没有 live agent 但仍有遗留写句柄的成员也会关闭句柄。
5. 清**投影缓存**行（整条血缘）。
6. **移除存储历史** — DSH `0.4.0+` 调用官方 `workspaceRegistry.deleteSession(sessionId)`：它按同一套血缘规则重算删除集合，先派发 `workspace/session-stop`，再为每个成员取得删除写预留，把会话目录重命名为残留后删除，更新 registry 的 header 索引、工作区记账、归档集与置顶集，并广播 `workspace/session-deleted`。官方调用**有错就抛**，由路由转成稳定错误码。较早的 DSH 没有这个接口：回退为由插件 `locate` 出日志目录后 `rm -rf`。
7. 对官方调用没有报告的成员（或旧版 DSH 的全部成员）做**工作区记账兜底清理**：每个工作区 `detachSession(id)`，再按需 `unarchiveSession` / `unpinSession`。

第 4、5、7 步是**容错**的（失败只记日志、不抛错），避免某个派生存储卡死导致日志残留。官方 `deleteSession()` 的失败（后端不支持、子代理根、仍被写占用、释放超时、删除失败）会以 409 / 500 和对应错误码返回；按官方语义，失败前已经释放的 Agent 和已取消的工作不会恢复，仍然存在的成员保留注册表状态，可以重试。

## 实现说明

插件分 Host / Client 两半，通过 **Connection 上的 HTTP 路由**通信：

| 文件 | 职责 |
|---|---|
| `lib/index.js` | Host 半边：注册 `POST /api/session-delete.delete`，血缘遍历、live 释放与有序删除（0.4+ 委托官方 `deleteSession`，旧版回退手工清理） |
| `lib/client.js` | 浏览器半边：菜单动作、带派生会话预览的确认弹窗、本地化结果与错误提示（控件全部内联，无 Harness 包依赖） |
| `cordis.patch.yml` | 插入唯一一条 Host 插件行 |
| `package.json` | bundle 清单：`dsh.bundle.patch` + web 端 `dsh.client` 配置 |
| `icon.svg`、`locale/*.json` | 插件管理页卡片元数据 |

## 验证清单

1. 侧栏悬停任一有内容的会话行，打开 `⋯` 菜单：能看到红字的**删除会话**
2. 在一个有子代理或侧边对话的会话上点它：弹窗会写明保留边界，并列出将一并删除的派生会话
3. 确认后：血缘里每一行都从侧栏消失，对应的 `~/.dsh/sessions/<项目>/<会话ID>/` 目录都不在了
4. 同一父会话 fork 或 rewind 出来的会话仍在侧栏
5. 侧栏搜索只存在于已删会话里的文字：无结果

## 已知边界

- 附件请求图缓存不清理，理由见上
- 血缘来自持久化 header 与 live `sessions.list()` 的并集；只存在于某处私有内存、两者都看不到的会话无法被遍历到
- `0.4.0-rc.1` 的 `workspaceRegistry.deleteSession()` 只提供在 Host 服务层，官方界面和 Remote 还没有删除入口，所以删除仍需本插件提供
- 官方删除路径要求后端 `capabilities().delete` 为真；随产品附带的 SQLite 持久化后端返回 `false`，此路径下插件会明确拒绝而不是绕过官方接口
- 删除是"整条血缘全或无"：任何一个后代在跑，整条都删不了。这是刻意的，半删会留下指向不存在父级的孤儿
- 客户端界面控件是内联实现而非复用宿主组件库。若 DSH 未来改动这些控件的视觉规范，插件需要跟进；代价换来的是不受宿主包变动影响
- 菜单动作通过 `ctx.contextMenus.register()` 贡献（`dsh.client.inject` 里声明 `@deepseek-ai/dsh-client-ui-context-menu`）。菜单里各动作的先后由 DSH 自己排布，插件不承诺具体位置

## 许可

MIT

## 相关

- DeepSeek Harness：https://www.deepseek.com/harness/
- 本插件未修改 DSH 任何文件，仅通过官方插件机制接入
