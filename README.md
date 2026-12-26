# HASHITA

> 本地动画 / 游戏库管理客户端 · Windows 桌面 · Tauri v2 + React + Rust

HASHITA 把散落在硬盘上的番剧与游戏目录扫描成可管理的条目，自动与 Bangumi 匹配绑定，统一管理收藏状态、观看进度、本地播放和分类整理。

**只做本地已有文件的管理与元数据同步，不提供、不托管、不分发任何影视或游戏资源。**

## 功能一览

### 媒体库与扫描

- 支持「目录型条目（一部番一个文件夹）」「根目录松散文件」与「本地视频」三种组织方式：动画 / 游戏 / 本地视频各自可配置多个资源根目录
- **本地视频**：根目录下每个第一层子目录各成一个条目；根目录直属散放视频归入以根目录名命名的条目；目录内视频递归收集（最多 4 层）并按自然序编号，保留进度与断点续播，不参与 Bangumi 匹配与绑定，支持在详情页设置自定义封面
- 同一目录下的不同季、剧场版拆成独立条目；同季不同压制组合并为一个条目
- 特典 / NCOP / 图集等附属内容独立编号为「特典 N」，排在正片之后，进度与正片互不覆盖
- 文件按自然序排列（`SP 2` 排在 `SP 10` 之前）
- 条目库可按标题 / 路径搜索，按收藏状态、是否绑定 Bangumi 等筛选，支持列表 / 封面视图和批量操作；本地视频有独立标签页并隐藏绑定相关列
- **文件清单**：动画与本地视频详情页支持列表 / 紧凑 / 封面三种展示模式；列表列可显隐、拖动表头排序、点击表头多级排序（Shift 追加次级），列含时长、分辨率、格式、音频、帧率、大小、修改日期、上次观看、状态与进度百分比；封面模式取视频 20% 处帧作缩略图，绑定动画优先显示 Bangumi 剧集标题；定位按钮调用系统默认文件管理器并选中文件（兼容 Arke）
- 自动匹配用内置「罗马音 → 日文原名」对照表把文件名映射到 Bangumi 条目；也可手动绑定、批量刷新元数据

### 内置播放器与播放

- **两种播放方式**：内置 libmpv 播放器，或外部播放器（PotPlayer / VLC / mpv / MPC 等，也支持系统默认关联程序）；在设置页切换。默认保持外部模式，兼容旧有使用习惯
- **内嵌渲染**：libmpv v0.42.0 通过 DirectComposition + D3D11 在 HASHITA 主窗口内显示视频，支持硬件解码；React 控件覆盖在视频之上。窗口缩放拖动使用 Composition 变换避免卡顿，全屏拖动会自动退出全屏并还原窗口尺寸
- **播放控制**：播放 / 暂停、进度条拖动（主画面实时跟随、过快时保留上一帧）、音量与静音、0.25×–4× 倍速、全屏切换、最小化、字幕与音轨切换、外挂字幕自动加载、播放列表、右键菜单、播放器设置中心与可自定义快捷键；`H` 可立即显示/隐藏全部浮层，播放中鼠标静止自动隐藏
- **进度条预览与章节**：悬停/拖动时显示 224px 预览小窗（章节标题 + 画面 + 时间）；两段式取帧：移动时先取关键帧快速跟随，指针停住约 150ms 后补精确帧；带章节的视频在进度条上显示刻度
- **画面填充三选**：保持比例留黑边（contain）/ 铺满裁剪（cover）/ 锁定窗口比例（lock-aspect，PotPlayer 式铺满不裁剪）
- **左上角透明 OSD**：快捷键操作提示；暂停时显示集号、文件名、时间/百分比与章节；缩放窗口时实时显示尺寸
- **业务融合**：详情页、选集面板与条目库入口均可启动播放；支持断点续播（未看完的集从上次位置继续，已看完的集从 0 重播）
- **自动连播**：按条目单独设置（保存在数据库中）：动画默认开启、本地视频默认关闭；内嵌播放器播到结尾（EOF）后自动播放下一集，最后一集正常结束，正片与特典不会互相串场
- **内存控制**：关闭播放器 10 秒后释放主 libmpv 引擎、D3D11 渲染器与预览/探测句柄（10 秒内重新播放会取消释放并复用）；主播放器默认预读缓存 64MiB / 15 秒；预览引擎限流（4 线程、16MiB 解复用、关闭读缓存）
- **播放历史**：条目库顶部展示最近 8 条播放记录（已看完 / 观看中与进度），点击进入条目详情；重复播放只更新同一集记录，播放失败不留空记录
- 窗口缩放、DPI 变化、全屏进出、最小化恢复时画面正常适配

### 进度与 Bangumi 同步

- 按集记录本地观看进度，播放中定时保存，拖动进度条或手动校正后立即同步，避免旧位置覆盖
- 支持手动校正单集进度；校正为 0 秒视为未看，会清除该集完成标记与播放历史
- 收藏状态（想看 / 在看 / 看过 / 搁置 / 抛弃）与评分（0–10）双向同步，动画与游戏措辞分开
- 内嵌播放器只有真正播到结尾（EOF）才标记完成并入推送队列；中途退出、切集、播放失败不会误判为看完；重复完成记录不重复入队
- 特典等附属内容不参与 Bangumi 同步
- 外部播放器无法区分「播完退出」与「中途关闭」，沿用原有规则：会话结束且观看时长 > 0 即入队
- 冲突可查看并批量裁决；推送队列可视化，失败自动重试；启动时自动拉取云端数据

### 分类、插件与界面

- **自定义分类**：独立分类页，分类卡可逐层下钻；分类嵌套最多 8 层、总量上限 10,000；条目与分类多对多；分类卡与分类内条目支持拖拽排序；封面支持名称、本地图片、轮播分类内条目封面
- **目录导入分类**：可把资源目录的层级结构直接导入成分类（如 `10月新番 / 恋爱 / 某番`），并自动归类目录下已有条目
- **插件**：支持界面插件与受限 WASM 能力插件
- **隐藏相关内容**：一键显示 / 隐藏成人内容；依据 Bangumi 标记、标签与人工裁定；「设置 → 成人内容 → 条目管理」可查看全部条目并随时改判为正常 / 成人 / 恢复自动判定
- **界面与主题**：无边框窗口、深 / 浅色底色、和色主题与自定义撞色、托盘留驻、单实例运行；设置页左右分栏独立滚动，「关于与更新」提供前往 GitHub 仓库入口
- **自动更新**：发现新版本可直接下载安装，安装包带签名校验；失败可退回发布页手动下载
- **维护**：孤立进度清理、元数据缓存统计与一键清空、日志滚动保存

## 安装

到 [Releases](https://github.com/mmtkx/HASHITA/releases) 下载最新 `HASHITA_x.y.z_x64-setup.exe`，双击按向导安装。

- 系统要求：Windows 10 / 11 x64
- 运行依赖 WebView2（Win11 自带，Win10 多数已预装；缺失时[手动安装](https://developer.microsoft.com/microsoft-edge/webview2/)）
- 安装包已内置内嵌播放所需的 libmpv / FFmpeg 运行库及许可证文件，无需另外下载 FFmpeg 或配置 mpv
- 0.0.6 起应用标识改为 `com.hashita.desktop`，与此前的版本在系统里是两个独立应用：不会覆盖安装，旧版需自行卸载，数据也不自动迁移（旧库在 `%APPDATA%\com.lagm.desktop`，需要时复制到新目录的 `data\`）

## 使用说明

### 播放

1. 在条目库或详情页选择要播放的剧集（特典显示为「特典 N」）
2. 使用外部播放器或内嵌播放器播放；可在「设置 → 播放方式」切换。内嵌播放提供完整控制层与快捷键
3. 退出播放器后进度自动保留，下次从断点继续；已看完的集重新播放会从头开始
4. 自动连播默认开启，可在播放器设置面板关闭

### 同步与数据

- 本地观看记录是事实来源；手动校正进度后会优先保护该进度，不被旧会话覆盖
- 使用同步功能前建议定期备份 `data\` 目录；Bangumi 同步需要先在账号页完成授权

## 环境要求（开发）

| 依赖 | 版本 | 说明 |
|---|---|---|
| Windows | 10 / 11 x64 | 当前仅支持 Windows |
| WebView2 | 系统自带或手动安装 | Tauri 运行时必需 |
| Rust | 1.95+ | 通过 `rustup` 安装 |
| Node.js | 20+ | 建议 22 |
| pnpm | 9+ | `npm i -g pnpm` |
| Git LFS | 3.x | 克隆仓库时拉取内置 libmpv 运行库 |

## 开始开发

```powershell
# 0. 克隆仓库并拉取 Git LFS 文件（vendor/libmpv/libmpv-2.dll）
git clone https://github.com/mmtkx/HASHITA.git
cd HASHITA
git lfs install
git lfs pull

# 1. 准备内置 Bangumi 应用凭据（真实 secret 不入库，复制模板后填写自己的应用）
copy crates/app-services/src/builtin.rs.example crates/app-services/src/builtin.rs
#    Bangumi 后台回调地址填 http://127.0.0.1:27432/callback

# 2. 安装依赖
pnpm install

# 3. 开发模式
pnpm tauri dev
```

### 检查与测试

```powershell
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
pnpm format:check
pnpm typecheck
pnpm lint
pnpm build
```

如果本机保留了 `scripts/verify.ps1`，可用 `pwsh -File scripts/verify.ps1 -Frontend` 一次跑完全部检查。修改播放器相关代码后，请同时运行后端测试与前端构建，并按需用真实音视频文件验证字幕、音轨、倍速与缩放全屏。

### 打包

```powershell
# 对外分发必须带路径脱敏，否则 exe 会写进编译机的用户名与仓库路径（本机自用可省掉这一行）
$env:RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=cargo --remap-path-prefix=$PWD=repo"
pnpm tauri build
```

构建完成后清除 `RUSTFLAGS`（`Remove-Item Env:RUSTFLAGS`），它参与编译指纹，留着会让后续 `cargo` 全量重建。

- 产物：`target/release/bundle/nsis/HASHITA_x.y.z_x64-setup.exe`
- 安装包会通过 `tauri.conf.json` 的 `bundle.resources` 自动携带 `vendor/libmpv/libmpv-2.dll` 及许可证/构建说明文件
- 版本号需要同时修改 `Cargo.toml`、`apps/desktop/package.json`、`apps/desktop/src-tauri/tauri.conf.json` 与根 `package.json`
- 发版时把更新说明写入 `latest.json`（客户端的新版弹窗会直接展示）；如果本机保留了 `scripts/build-release.ps1`，可运行 `pwsh -File scripts/build-release.ps1 -Bundled -Notes "本次更新…"`，或把说明放到本地 `release-notes/v<版本>.md`（该目录已被 `.gitignore` 忽略，不入库，只随打包读取）

**关于 Git LFS 与 libmpv**：`vendor/libmpv/libmpv-2.dll` 约 120 MB，通过 **Git LFS** 跟踪。未执行 `git lfs pull` 时该文件只是指针，Tauri 打包会缺少播放运行库；后续不更新 mpv 内核时该文件不会变化，也不会产生新的 LFS 对象。许可证与构建信息见 [vendor/libmpv/README.md](vendor/libmpv/README.md)。

## 数据存放位置

发布版把应用数据放在**安装目录的 `data\`** 下，整个安装目录拷贝走即可迁移到另一台机器：

| 内容 | 路径（默认） |
|---|---|
| 条目库、设置、进度、播放历史 | `<安装目录>\data\library.db` |
| 插件 | `<安装目录>\data\plugins` |
| 分类封面副本 | `<安装目录>\data\category-covers` |
| 本地视频自定义封面 | `<安装目录>\data\item-covers` |
| 日志 | `<安装目录>\data\logs`（滚动保存） |
| 元数据缓存（含文件清单缩略图） | `<安装目录>\data\metadata`（设置页可改） |
| Bangumi token | Windows 凭据管理器（不落明文文件） |

- 安装目录不可写时（例如装到 `Program Files` 又无管理员权限）自动回退：数据回 `%APPDATA%\com.hashita.desktop`、缓存回 `%LOCALAPPDATA%\HASHITA`
- 资源根目录（动画 / 游戏）由你自己指定，不会跟着软件移动
- 卸载时会询问是否保留数据；选择保留则把 `data\` 备份到 `%LOCALAPPDATA%\HASHITA\data-backup`
- 软件只读媒体文件；「删除资源」是需要二次确认的显式操作，默认移入回收站

## 第三方数据与许可

- **动画标题对照表**：`crates/bangumi-sync/data/titles.tsv` 来自 [anime-offline-database](https://github.com/manami-project/anime-offline-database)，以 **ODbL v1.0 + DbCL v1.0** 分发；衍生数据文件同样以 ODbL v1.0 提供，来源、快照日期与更新方式见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
- **内嵌播放库**：**libmpv v0.42.0**（LGPL-2.1-or-later）与内嵌 **FFmpeg**（LGPL-3.0-or-later），通过独立 DLL 动态加载，随安装包附带许可证正文、FFmpeg 构建信息与替换说明，详见 [vendor/libmpv/README.md](vendor/libmpv/README.md) 与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)
- **项目代码**：以 [MIT](LICENSE) 许可发布
- **安全说明**：内置 Bangumi 应用凭据的性质（属公开信息、不构成漏洞）与安全范围见 [SECURITY.md](SECURITY.md)

## 二次开发与分发

欢迎 fork、修改和再分发，不需要事先征得同意。分发时请遵守以下要求：

1. **保留许可与版权声明**：再分发源码或二进制时须附上 [LICENSE](LICENSE) 与原版权声明（MIT 的唯一硬性要求）
2. **保留第三方许可**：随包分发 libmpv / FFmpeg 时须附带 LGPL 许可证正文、构建信息与第三方声明；修改或再分发 `titles.tsv` 时衍生数据仍以 ODbL v1.0 提供
3. **替换内置 Bangumi 应用凭据**：`crates/app-services/src/builtin.rs` 是本项目的 OAuth 公共客户端应用，直接分发会让所有使用者共用同一份配额；请注册自己的 Bangumi 应用后替换
4. **不要借名义背书**：MIT 不授予商标权；修改版请改名或注明「基于 HASHITA 修改」
5. **标明本项目仓库地址**：<https://github.com/mmtkx/HASHITA>

## 使用协议与免责声明

以下约定说明使用本软件时的责任边界；**不改变代码在 [LICENSE](LICENSE) 中的 MIT 许可**，若与许可条款冲突，以许可证正文为准。

- **合法使用**：本软件仅用于管理你合法拥有的本地媒体文件。你应自行确保所管理的内容、获取方式及使用行为符合当地法律法规；不得利用本软件从事侵权、盗版传播或绕过 DRM 等行为。
- **不提供资源**：本项目不提供、不托管、不下载任何影视或游戏内容，也不对资源根目录中的文件来源负责。
- **第三方服务**：本项目是第三方工具，与 Bangumi 官方无隶属或合作关系。账号注册、登录、API 限流、封禁或数据变更均按 Bangumi 平台规则处理；因违反其服务条款产生的后果由使用者自行承担。
- **数据与同步风险**：软件按「现状」提供，不保证服务或同步结果永不中断、无错误。Bangumi 同步与自动匹配可能受网络、接口变更、账号状态影响；重要数据请自行定期备份 `data\` 目录。
- **本地数据与网络**：软件默认不收集遥测或上传本地媒体文件；仅在绑定元数据、封面缓存、进度同步与检查更新等操作时向 Bangumi / GitHub 等对应服务发起必要网络请求，凭据保存在 Windows 凭据管理器或本地数据目录中。
- **插件与第三方组件**：安装第三方界面插件或 WASM 能力插件由你自行选择并承担风险；第三方组件（Bangumi 数据、libmpv、FFmpeg 等）分别遵循其自身许可证。
- **免责**：在法律允许的最大范围内，作者不对因使用或无法使用本软件造成的直接或间接损失（包括数据丢失、账号异常、设备故障等）承担责任；完整担保免责声明见 [LICENSE](LICENSE)。通过非本项目渠道获取的修改版或重新打包版本由分发者自行负责。
