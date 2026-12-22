# HASHITA 前端接口与通信契约

> 用途：给**接手重构前端的助手**看的唯一契约。后端（Rust）不改的前提下，前端可以整体重写；
> 但下面列出的命令名、参数名、返回结构、事件主题、错误码、领域语义都不能变。
>
> 生成时间：2026-12-06（对应 0.0.5）。命令与事件从源码逐条核对：
> `crates/app-services/src/commands.rs`、`crates/app-services/src/dto.rs`、
> `crates/library-core/src/events.rs`、`apps/desktop/src/api.ts`、`apps/desktop/src-tauri/src/main.rs`。

---

## 1. 运行形态与硬约束

| 项 | 事实 |
| --- | --- |
| 外壳 | Tauri v2 + WebView2（仅 Windows 10/11） |
| 前端栈 | React 19 + TypeScript 5.9 + Vite 7（`apps/desktop/`） |
| 后端 | Rust workspace（`crates/*` + `apps/desktop/src-tauri`） |
| 依赖包 | 只有 `@tauri-apps/api@2.12.4`、`@tauri-apps/plugin-dialog@2.8.4`、`react`、`react-dom` |
| 权限 | 只有 `core:default` + `dialog:default`（`src-tauri/capabilities/default.json`）；**没有 fs / shell / http 权限** |
| CSP | `default-src 'self'`；`script-src 'self' blob:`（UI 插件用 blob 动态 import）；`connect-src ipc: http://ipc.localhost`；`img-src 'self' asset: http://asset.localhost blob: data: https://lain.bgm.tv`（**只放行了 bgm.tv 一个外部图源**） |
| 通信 | 前端**只能**经 Tauri command / event 与后端交互，禁止直连数据库或读写文件 |

**硬约束**

1. 不要引入新的前端依赖（尤其是状态库、UI 库）：CSP、体积、离线可用性都以当前依赖集为准。
2. 不要在前端拼 SQL、拼路径、直接调播放器：这些都在 Rust 侧。
3. 不要把页面状态塞进 URL / 路由库：当前是 `App.tsx` 里的 `useState<View>`，换成路由库也行，
   但要保持「详情页记住从条目库还是分类页进入」这一行为。
4. 加载 UI 插件的动态 `import(blobUrl)` 依赖 `script-src 'self' blob:`，改 CSP 会让插件失效。
5. 外部图片只有 `https://lain.bgm.tv` 放行：换头像 / 封面图源会被 CSP 拦截。现有代码对头像做了
   加载失败回退（字母块），重构时若去掉这个回退会出现破图。
6. 更新检查：`UpdateCheck.autoInstall` 为 false 时只能打开 `releaseUrl` 让用户手动下载，
   不能强行调用 `install_update`。

**构建 / 验证**

```powershell
# 开发
pnpm -C apps/desktop dev            # 只有前端，后端命令会失败
pnpm -C apps/desktop tauri dev      # 完整应用（推荐）

# 收尾验证（一次跑完 fmt / clippy / 全部测试 / prettier / tsc / eslint / build）
pwsh -File scripts/verify.ps1 -Frontend

# 打测试 exe（remap + strip，禁止用裸 pnpm tauri build 分发）
pwsh -File scripts/build-release.ps1
```

---

## 2. 通信模型

### 2.1 命令（前端 → 后端）

```ts
invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>
```

- **参数名用 camelCase**（如 `itemId`）。Tauri 会映射到 Rust 的 `snake_case` 形参。
- **返回值是 camelCase**：后端 DTO 统一 `#[serde(rename_all = "camelCase")]`。
- **失败时 reject 一个 `{ code, message }` 对象**（不是 Error 实例）。前端封装把它转成 `ApiError`
  （`apps/desktop/src/api.ts`）：

```ts
class ApiError extends Error { readonly code: string }
// 判定：err instanceof ApiError && err.code === 'sync_not_authorized'
```

- 所有命令都是 `async`；耗时的命令内部走线程池（`run_blocking`），**不会阻塞 IPC**，
  但连续大量调用仍会排队，见第 9 节。

### 2.2 事件（后端 → 前端）

- **单通道**：`hashita://event`（常量 `EVENT_CHANNEL`）。
- **信封结构**：

```ts
interface AppEventEnvelope {
  topic: string;                    // 如 "player:session:progress"
  payload: Record<string, unknown>; // 字段已是 camelCase，且不含 topic
  emittedAt: string;                // ISO8601
}
```

- 订阅必须保存返回的取消函数并在卸载时调用，否则切换页面后重复处理：

```ts
const unlisten = await subscribeAppEvents(handler);
return () => unlisten();
```

- **主题命名规则**：`<domain>:<entity>:<action>`，全小写，三段；禁止运行时拼主题名，
  后端只从 `AppEvent` 枚举出事件。

### 2.3 为什么没有 HTTP

所有网络（Bangumi、GitHub 更新检查、封面下载）都在 Rust 侧完成，前端不持有 token、不直连外网。
重构时不要把 Bangumi 调用挪到前端。

---

## 3. 前端数据层（`apps/desktop/src/api.ts`）

- 这是**唯一**允许 `invoke` / `listen` 的文件（除 `plugins/host.ts` 复用它的封装）。
- 结构：类型定义（`ItemSummary`、`Category`…）→ `call<T>()` 封装 → 每个命令一个导出函数。
- 扩展新命令的流程（顺序不能变）：
  1. `crates/app-services/src/dto.rs` 加/改 DTO（`camelCase`）；
  2. `commands.rs` 加 `#[tauri::command]` 函数；
  3. `apps/desktop/src-tauri/src/main.rs` 的 `invoke_handler` 注册；
  4. `api.ts` 加类型 + `call<T>('name', {...})`；
  5. 跑 `verify.ps1 -Frontend`。

---

## 4. 命令全表（87 个）

> 「参数」列为前端传入的 camelCase 名字；省略号表示可选。标注 ⚠️ 的是**昂贵**命令，见第 9 节。

### 4.1 设置与系统目录

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `get_settings` | — | `Settings` | 含内置 Bangumi 凭据状态（`bangumiBuiltin`） |
| `save_settings` | `input: SettingsInput` | `Settings` | 根目录变更后后端会后台扫描 |
| `set_hide_nsfw` | `hide: boolean` | `Settings` | 条目库 / 分类页右上角圆钮 |
| `app_folders` | — | `AppFolder[]` | 软件目录 + 资源目录，含 `exists` |
| `open_folder` | `path` | `void` | 资源管理器打开 |
| `open_log_dir` | — | `void` | |
| `log_location` | — | `LogLocation` | 日志目录与文件数 |
| `app_version` | — | `string` | 取自 `tauri.conf.json`，不是 crate 版本 |
| `ui_ready` | — | `void` | 界面就绪打点（CSP 白屏时用于排查） |

### 4.2 扫描与条目

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `scan_library` | — | `ScanSummary` | 扫描两个根目录；**会删除**本次未产出的旧条目记录（不动磁盘） |
| `list_items` ⚠️ | `kind?: ItemKind \| null` | `ItemSummary[]` | 每条都会 probe 目录，拿 `media.fileCount / episodeHint` |
| `get_item` ⚠️ | `id` | `ItemDetail` | `{ item, files: MediaFile[] }`，probe 一次 |
| `bind_bangumi_subject` | `itemId`, `subjectId?: number \| null` | `ItemSummary` | 传 null 解绑 |
| `search_bangumi` | `itemId`, `keyword?: string \| null` | `SubjectSearchHit[]` | 未传 keyword 时用条目标题 |
| `bangumi_subject_preview` | `subjectId` | `SubjectPreview` | 搜索面板预览（简介 / 标签 / 关联 / 封面） |
| `auto_match` | — | `AutoMatchReport` | 批量匹配未绑定条目 |
| `pull_item_now` | `itemId` | `ItemSummary` | 单条立即拉取云端收藏 |
| `refresh_metadata_batch` | `ids: string[]` | `BatchRefreshResult` | 并发 3，逐条发 `metadata:batch:progress` |
| `cache_metadata` | `itemId` | `MetadataCacheResult` | |
| `item_cover` | `itemId` | `string \| null` | data URL |
| `item_covers` | `ids: string[]` | `Record<string,string>` | 批量取图，只返回已缓存的 |
| `set_item_nsfw` | `id`, `state: NsfwState` | `ItemSummary` | |
| `nsfw_candidates` | — | `ItemSummary[]` | 未判定条目，供人工裁定 |
| `nsfw_items` | — | `ItemCandidate[]` | 全部条目的成人内容标记，只查库、不探测、不受隐藏开关影响 |
| `rescan_nsfw` | — | `NsfwRescan` | |
| `clear_items` | `kind?: ItemKind \| null` | `number` | 只删记录，不动文件 |
| `trash_items` | `ids: string[]` | `BatchDeleteResult` | 移入回收站，逐条结果 |
| `delete_item` | `id`, `mode: 'trash' \| 'permanent'`, `confirm?` | `DeleteReport` | 永久删除必须传条目标题作 `confirm` |
| `open_in_explorer` | `itemId`, `fileName?` | `void` | |
| `list_subdirs` | `path?: string \| null` | `DirListing` | 设置页选目录（`{path,parent,entries}`） |
| `list_exe_files` | `path` | `FileEntry[]` | 游戏绑定选 exe |

### 4.3 播放与进度

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `game_status` | `itemId` | `GameStatus` | |
| `set_game_binding` | `itemId`, `exePath` | `GameStatus` | |
| `start_game` | `itemId` | `RunningGame` | 未绑定报 `binding_missing` |
| `running_games` | — | `RunningGame[]` | |
| `active_sessions` | — | `ActiveSession[]` | 播放中会话（详情页高亮当前集） |
| `play_episode` | `itemId`, `fileName` | `PlayingSession` | 返回值里 `resumeApplied` 表示是否真的续播了；已完成（`completed`）的集从 0 重播 |
| `play_next_episode` | `itemId`, `episode` | `PlayingSession \| null` | 已是最后一集返回 null（连播用） |
| `list_progress` | `itemId` | `ProgressRow[]` | `{episode, watchedSeconds, source, updatedAt, completed}` |
| `set_progress` | `itemId`, `episode: number`, `watchedSeconds: number` | `ProgressRow` | `episode` 必须 > 0；0 秒 = 未看并移除播放历史；清除完成标记；账号已绑定时会入同步队列（特典除外） |
| `list_play_history` | `limit?: number` | `PlayHistoryRow[]` | 最近播放历史，同一 `(itemId, episode)` 只保留一行；位置与完成状态取自 `progress`，特典带 `special/specialIndex` |
| `set_collection` | `itemId`, `collectionStatus?: number \| null`, `rating?: number \| null` | `CollectionInfo` | 1–5 / 0–10；未绑定不入队 |

### 4.4 Bangumi 同步与授权

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `bangumi_status` | — | `BangumiStatus` | 授权 / 账号 / token 剩余天数 / 内置标记 |
| `bangumi_account` | — | `AccountInfo` | 侧栏头像昵称 |
| `save_bangumi_config` | `input` | `BangumiStatus` | 内置凭据时后端拒绝写入 |
| `bangumi_authorize` | — | `BangumiStatus` | 起本地回调服务，阻塞到用户完成授权 |
| `bangumi_logout` | — | `BangumiStatus` | |
| `bangumi_complete_manual` | `callback: string` | `BangumiStatus` | 手动粘贴回调 URL |
| `sync_stats` | — | `SyncStats` | `{authorized, pending, failed, done, unresolvedConflicts}` |
| `list_sync_queue` | — | `SyncQueueItem[]` | |
| `push_pending` | `limit?: number` | `PushReport` | |
| `sync_pull` | — | `PullReport` | 拉取全部已绑定条目；**开头会清理旧规则误记的进度冲突** |
| `list_conflicts` | — | `ConflictItem[]` | |
| `resolve_conflicts` | `conflictIds: string[]`, `choice: 'local' \| 'cloud'` | `ResolveReport` | |
| `discard_sync_entry` | `id` | `boolean` | 丢弃一条待推送 |

### 4.5 分类（树 + 排序 + 封面）

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `list_categories` | — | `Category[]` | 全量树，前端自己按 `parentId` 分组 |
| `create_category` | `name`, `parentId?: string \| null` | `Category[]` | 上限 10000 个 / 5 层 |
| `detect_category_dirs` | 无 | `CategoryDirRoot[]` | 探测资源根下的目录树，给出分类候选（根目录即一级分类，超 5 层标记 `truncated`） |
| `import_category_dirs` | `items: {path,name,parentPath?}[]` | `{categories,linked,messages}` | 按目录建分类并把目录下已有条目归类（最深命中优先） |
| `prune_resource_roots` | 无 | `string[]` | 移除磁盘上已不存在的资源目录（掉盘时保留）；返回被移除的路径 |
| `rename_category` | `id`, `name` | `Category[]` | |
| `move_category` | `id`, `parentId: string \| null`, `sortOrder: number` | `Category[]` | 改父级 / 指定序号 |
| `move_category_beside` | `id`, `targetId`, `after: boolean` | `Category[]` | 拖拽插入用：插到目标的同级前 / 后，事务内整层重排 |
| `swap_category_order` | `id`, `delta: number` | `Category[]` | 上移 / 下移按钮（±1） |
| `delete_category` | `id` | `Category[]` | 只删组织关系，含子树 |
| `assign_items_to_category` | `categoryId`, `itemIds: string[]` | `Category[]` | 追加，`sort_order` 取 max+1 |
| `unassign_items_from_category` | `categoryId`, `itemIds: string[]` | `Category[]` | |
| `set_item_categories` | `itemId`, `categoryIds: string[]` | `Category[]` | 详情页勾选式编辑 |
| `item_categories` | `itemId` | `Category[]` | |
| `list_category_items` | `categoryId` | `ItemCandidate[]` | **只查库，不 probe**（没有 media） |
| `move_category_item` | `categoryId`, `itemId`, `targetId`, `after` | `ItemCandidate[]` | 分类内条目排序，整组重排 |
| `list_category_candidates` | `categoryId?: string \| null` | `ItemCandidate[]` | 待归类抽屉；**只查库**，前端渲染上限 200 行 |
| `list_uncategorized_items` | 无 | `ItemCandidate[]` | 未归入任何分类的条目（分类页「未分类」节点；只查库） |
| `set_category_cover` | `id`, `kind: 'title' \| 'image' \| 'carousel'` | `Category[]` | |
| `set_category_cover_image` | `id`, `fileName`, `data: string`(base64) | `Category[]` | 后端复制图片到应用数据目录 |
| `category_cover_images` | — | `Record<string,string>` | 本地图片封面的 data URL |
| `category_cover_preview` | `limit?: number` | `Record<string,string[]>` | 轮播来源的 id 列表（不带图） |

### 4.6 插件

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `plugin_list` | — | `PluginOverview` | `{dir, plugins[]}` |
| `plugin_install` | `path` | `PluginOverview` | |
| `plugin_set_enabled` | `id`, `enabled` | `PluginOverview` | |
| `plugin_uninstall` | `id` | `PluginOverview` | |
| `plugin_ui_entry` | `id` | `PluginEntry` | UI 插件入口源码（用于 Blob import） |
| `plugin_read_items` | `id` | `ItemSummary[]` | 需 `read:library` 权限 |
| `plugin_emit` | `id`, `name`, `payload?` | `void` | 需 `emit:events` 权限 |
| `plugin_ui_unloaded` | `id` | `void` | 卸载时通知后端 |
| `plugin_invoke` | `id`, `input?: unknown` | `PluginInvocation` | 能力插件调试调用（WASM 沙箱） |

### 4.7 导入、元数据缓存、维护、更新

| 命令 | 参数 | 返回 | 备注 |
| --- | --- | --- | --- |
| `import_targets` | `paths: string[]` | `ImportTargets` | 拖入前询问落点：识别类型 + 可选根目录（多个时才需要选） |
| `import_drop` | `paths: string[]`, `rootId?: string \| null` | `ImportReport` | 目录 / zip → 识别 → 移动到指定根目录（省略取同类型第一条）→ 重扫 |
| `metadata_cache_stats` | — | `CacheStats` | 占用、条目目录数、文件数 |
| `clear_metadata_cache` | — | `CacheClearResult` | 只删缓存 |
| `cleanup_orphan_progress` | — | `number` | 删「磁盘上已不存在集号」的进度行；目录不可读时跳过 |
| `check_update` | — | `UpdateCheck` | `{hasUpdate, latestVersion, notes, ...}` |
| `install_update` | — | `void` | 下载安装包并启动安装程序 |
| `open_external` | `url` | `void` | 只允许 http(s)，拒绝其它 scheme |

---

## 5. 事件全表（20 个主题）

字段为 envelope.payload（camelCase）。**所有事件都必须能容忍重复投递**（广播不保证顺序之外的语义）。

| topic | payload | 用途 |
| --- | --- | --- |
| `library:item:created` | `{id, kind, title, folderPath}` | 条目列表需刷新 |
| `library:item:updated` | `{id, kind, title, folderPath}` | 同上 |
| `library:item:deleted` | `{id, kind, title}` | 同上 |
| `library:item:bound` | `{id, bangumiSubjectId}` | 绑定变化 |
| `scanner:job:started` | `{kind, root}` | 可显示扫描中 |
| `scanner:job:finished` | `{kind, root, created, updated, unchanged}` | 刷新列表 |
| `scanner:job:failed` | `{kind, root, message}` | 提示错误 |
| `launcher:game:started` | `{itemId, exePath, pid}` | 游戏运行状态 |
| `launcher:game:exited` | `{itemId, pid}` | 同上 |
| `player:session:started` | `{itemId, episode, fileName, pid}` | 详情页高亮 |
| `player:session:progress` | `{itemId, episode, watchedSeconds}` | 进度实时更新（1s 轮询去重） |
| `player:session:finished` | `{itemId, episode, watchedSeconds}` | **连播入口**（见 8.3） |
| `metadata:batch:progress` | `{done, total, itemId, ok}` | 批量刷新进度条 |
| `metadata:cover:ready` | `{itemId}` | 封面已缓存，可重取图 |
| `sync:queue:enqueued` | `{id, itemId, op}` | 推送队列变化 |
| `sync:conflict:detected` | `{itemId, field}` | 冲突计数 |
| `plugin:lifecycle:loaded` | `{id}` | |
| `plugin:lifecycle:unloaded` | `{id}` | |
| `plugin:event:emitted` | `{id, name, payload}` | 插件自定义事件 |
| `bangumi:auth:changed` | `{authorized}` | 侧栏账号、账号页刷新 |

---

## 6. 错误码

失败统一 `{code, message}`，`message` 已是可直接展示的中文（保留原样，不要重写文案）。

| code | 来源 | 处理建议 |
| --- | --- | --- |
| `validation_error` | 参数校验 | 直接展示 |
| `item_not_found` | 条目不存在 | 返回列表并提示 |
| `invalid_category` | 分类名 / 层级 / 上限 | 直接展示 |
| `roots_overlap` | 两个根目录互相嵌套 | 引导去设置 |
| `path_unavailable` | 目录不可读 | 提示检查磁盘 / 盘符 |
| `fs_error` / `db_error` / `db_pool_error` | IO / SQLite | 展示 + 记录 |
| `plugin_error` | 插件安装 / 调用 | 展示 |
| `scan_error` | 扫描失败 | 展示 |
| `update_error` | 检查更新 | 设置页展示详情 |
| `sync_not_authorized` | 未授权 Bangumi | **必须分支处理**：引导去设置授权 |
| `sync_api_error` | Bangumi 接口失败 | 展示，可重试 |
| `binding_missing` | 游戏未绑定 exe | **必须分支处理**：打开 exe 选择器 |
| `player_not_configured` | 播放器路径无效 | 引导去设置 |
| `player_default_handler_not_found` | 系统没有关联播放器 | 引导去设置外部播放器 |
| `unknown` | 前端兜底 | 展示原文 |

---

## 7. 领域语义（前端不能假设，但必须尊重）

1. **条目身份** = `(folder_path, file_filter)`。前端只见 `id`，不要用标题或路径当 key。
2. **集号 `episode` 是进度主键**且全局唯一：正片 1..N，附属内容接在后面顺延。
   附属内容额外有 `specialIndex`（1 起），界面显示「特典 N」，但**读写进度必须用 `episode`**。
3. **附属内容不进 Bangumi 同步**（云端没有对应剧集），`set_progress` 传特典集号不会入队。
4. **扫描即收敛**：`scan_library` 会删掉「本次未产出」的条目记录（连同进度与绑定），但不动磁盘文件。
   换根目录后旧条目会消失，这是既有设计。
5. **分类上限**：最多 10000 个、5 层；同层重名会被拒。
6. **单集进度冲突只有单向判定**：只有「云端看过、本地未看」算冲突；本地看过 / 云端没标 = 待推送。
7. **删除**：永久删除必须让用户输入条目标题作为 `confirm`；只允许删除根目录内的内容。
8. **NSFW 开关是全局的**：`hideNsfw` 同时作用于条目库与分类页（含分类内的条目、抽屉候选）。
9. **分类排序值**：`sort_order` 只在后端有意义；前端拿到的 `Category[]` 已排好序，不要自己重排。

---

## 8. 当前前端结构与必须保留的行为

### 8.1 视图与刷新

`App.tsx` 用 `useState<View>`：

```ts
type View =
  | { name: 'library' }
  | { name: 'detail'; id: string; from: 'library' | 'categories' }
  | { name: 'categories' } | { name: 'sync' } | { name: 'account' } | { name: 'settings' };
```

- 详情页必须记住 `from`：返回按钮回到来源页。
- `libraryVersion` 计数器：收到 `library:item:*` / `scanner:job:finished` 时 +1，作为列表刷新信号。
- 启动 6 秒后静默 `check_update()`（仅 PROD），有新版才显示顶栏提示。

### 8.2 全局事件处理（App 层，不要下沉到页面）

- `library:item:*` / `scanner:job:finished` → 刷新条目列表。
- `bangumi:auth:changed` → 重取账号。
- `player:session:finished` + `localStorage['hashita.autoNext'] === '1'` → `play_next_episode`。
  **必须放在 App 层**：切到别的页面也要继续连播。

### 8.3 提示与消息窗口

- 统一组件 `components/MessageBar.tsx`：页面顶部常驻占位框，无消息时只留边框。
- 普通提示 5 秒、错误 8 秒自动消失（依赖 `kind + text`，不要改成依赖对象，否则定时器会被重置）。
- 拖动提示（分类页）由拖拽生命周期手动清除，不走计时。
- 保留在卡片内的上下文提示（不要迁移）：设置页「文件夹一览」「检查更新」的错误、`BangumiAuth` 内部提示、
  App 层拖入导入报告（固定浮层）。

### 8.4 分类页的拖拽（手写 pointer 事件，最容易重构坏）

- 不用 HTML5 DnD：WebView2 会把它当成系统文件拖放，触发导入遮罩。
- 拖动开始时**冻结各卡片布局**（`getBoundingClientRect`），之后只按「光标落在哪两张卡之间」算槽位；
  实时读位置会因占位卡位移形成反馈回路，表现为抖动。
- 拖动结束时 `pointerup` / `pointercancel` / `window.blur` 都要收尾（被拖卡片从 DOM 摘掉会触发
  `pointercancel`，只监听 `pointerup` 会一直卡在拖动状态）；建议 `setPointerCapture` 到 `document.body`。
- 让位动画：摘掉被拖卡 → 插入虚线占位卡 → 其余卡片 FLIP（`offsetLeft/offsetTop` + `element.animate`，360ms）。
- 落点语义：本层卡片之间 = 插入排序；卡片中心 40%×40% = 成为子分类；本层空白 / 本层条目卡 = 加入当前分类；
  面包屑 = 整层移动；拖回抽屉 = 取消。
- 条目卡拖动：条目之间 = 分类内排序（`move_category_item`）；拖到分类卡 = 归类。

### 8.5 设计变量（若沿用现有外观）

`styles.css` 的 `:root`：`--bg #0f1218`、`--bg-elevated #161b24`、`--bg-hover #1d2430`、`--border #262e3c`、
`--text #e6e9ef`、`--text-muted #96a0b3`、`--accent #e2574c`、`--ok #3fb950`、`--danger #f85149`、
`--accent-soft / --ok-soft / --danger-soft`、`--radius 10px`，`color-scheme: dark`。

---

## 9. 性能与调用纪律

| 命令 | 代价 | 纪律 |
| --- | --- | --- |
| `list_items` | O(条目数) 次目录 probe | 只在页面进入 / 显式刷新时调用；**不要**放进 render 或每次事件里 |
| `get_item` | 1 次 probe | 详情页进入时调一次 |
| `item_covers` | 批量解码封面 | 按可见集合调用，别一次几千条 |
| `list_category_items` | 只查库 | 可随分类切换频繁调用 |
| `list_category_candidates` | 只查库 | 前端渲染上限 200 行，超出靠搜索缩小 |
| `push_pending` / `sync_pull` | 网络 | 用户显式触发；不要在事件回调里自动重试 |
| `refresh_metadata_batch` | 网络 + 磁盘 | 并发 3，靠 `metadata:batch:progress` 驱动 UI |
| `category_cover_preview` | 只查库 | 轮播用，传 `limit` 限制数量 |

---

## 10. 重构检查清单（照着做就不会踩坑）

- [ ] 所有 `invoke` 仍走 `api.ts` 的 `call()`，错误仍是 `ApiError{code,message}`。
- [ ] 事件订阅在卸载时 `unlisten`，连播逻辑仍挂在 App 层。
- [ ] 详情页仍记录来源页（`from`）。
- [ ] `list_items` 没被放进高频路径。
- [ ] 提示仍走 `MessageBar`，且没有把它改成 `position: fixed`（会遮住内容）。
- [ ] 分类拖拽保留了「冻结布局 + 间隙判定 + pointercancel 收尾」三件事。
- [ ] 特典仍显示「特典 N」，读写进度仍用 `episode`。
- [ ] 没有新增前端依赖，没有放宽 CSP，没有申请 fs/shell 权限。
- [ ] `pwsh -File scripts/verify.ps1 -Frontend` 通过。

---

## 11. 附录：关键 DTO（其余见 `apps/desktop/src/api.ts`）

```ts
// 分类：写操作统一返回最新全量列表
Category { id; name; parentId; sortOrder; depth /* 根=1 */; itemCount /* 仅直属 */;
           coverKind: 'title'|'image'|'carousel'; hasCover }

// 列表用的轻量条目：没有 media
ItemCandidate { id; kind: ItemKind; title; folderPath; nsfw: 'unknown'|'safe'|'adult' }

// 条目摘要（list_items / get_item 才有 media）
ItemSummary { id; kind; title; bangumiSubjectId; folderPath; createdAt; updatedAt;
              collectionStatus /*1-5*/; rating /*0-10*/; collectionUpdatedAt;
              nsfw; media: { fileCount; episodeHint } }

MediaFile { name /* 相对路径 */; sizeBytes; episode; group?; special; specialIndex? }

PlayingSession { itemId; episode; fileName; uri; pid; startedAt; startSeconds; resumeApplied }
ProgressRow    { episode; watchedSeconds; source; updatedAt; completed }
PlayHistoryRow { itemId; itemTitle; itemKind; episode; fileName; special; specialIndex;
                 status /* watching|watched */; watchedSeconds; completed; startedAt; updatedAt }

ConflictItem { id; itemId; itemTitle; field /* collection_status|rating|progress:N */;
               localValue; cloudValue; localTs; cloudTs }

UpdateCheck  { currentVersion; latestVersion; hasUpdate; releaseUrl; notes; publishedAt; autoInstall }
```

---

## 12. 需要动后端时的边界

本文只覆盖前端重构。若确实要加命令：见第 3 节的五步流程；并且**不要**改动
`crates/library-core`（数据库 / 仓储）、`crates/bangumi-sync`（认证与冲突语义）、
`crates/player-adapter`（播放器参数与续播）这三处的既有对外行为，它们有对应的测试锁定。
