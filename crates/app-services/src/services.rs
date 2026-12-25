use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use bangumi_sync::{
    BangumiClient, BangumiHttpClient, CollectionPayload, InMemoryTokenStore, KeyringTokenStore,
    LocalCollection, LocalProgress, MetadataCache, OAuthConfig, ProgressPayload,
    SyncConfigProvider, SyncEngine, SyncResult as SyncOpResult, TokenStore,
};
use launcher::{Launcher, RunningGame};
use library_core::binding::SqliteGameBindingRepository;
use library_core::category::{
    item_key as category_item_key, parse_cover_kind, Category, CategoryRepository, COVER_IMAGE,
};
use library_core::db::Db;
use library_core::events::PlayerTrackPayload;
use library_core::file_meta::{FileMetadataRepository, NewFileMeta, SqliteFileMetadataRepository};
use library_core::history::{PlayHistoryRepository, SqlitePlayHistoryRepository};
use library_core::metadata::{MetadataIndexRepository, SqliteMetadataIndexRepository};
use library_core::model::{
    ItemKind, LibraryItem, MediaProbe, NsfwState, ProgressSource, ScanReport,
};
use library_core::plugin::{PluginRegistryRepository, SqlitePluginRegistryRepository};
use library_core::progress::{ProgressRepository, SqliteProgressRepository};
use library_core::repo::{LibraryRepository, SqliteRepository};
use library_core::settings::{keys as setting_keys, SqliteSettingsStore};
use library_core::sync::{
    ConflictRepository, SqliteConflictRepository, SqliteSyncQueueRepository, SyncQueueRepository,
};
use library_core::{AppEvent, CoreError, EventBus, GameBindingRepository};
use player_adapter::{
    ActiveSession, EmbeddedMpvAdapter, ExternalPlayerAdapter, MpvConfig, MpvEvent, MpvState,
    MpvStatus, Player, PlayerBackend, PlayerError, PlayingSession, SystemDefaultPlayer, TrackInfo,
    TrackKind, EMBEDDED_PID,
};
use plugin_host::{
    load_manifest, CapabilityRuntime, HostBridge, Permission, PluginHost, PluginKind,
    ValidatedPlugin, MANIFEST_FILE,
};
use scanner_anime::AnimeScanner;
use scanner_game::GameScanner;
use scanner_video::VideoScanner;

use crate::category_import;
use crate::delete::{DeleteMode, FolderRemover, SystemRemover};
use crate::dto::{
    AccountDto, AppFolderDto, AutoMatchReportDto, BangumiStatusDto, BatchDeleteDto,
    BatchRefreshDto, CacheClearDto, CacheStatsDto, CategoryDirRootDto, CategoryDto,
    CategoryImportItemDto, CategoryImportResultDto, CollectionDto, ConflictDto, DeleteItemDto,
    GameBindingDto, GameStatusDto, ImportReportDto, ImportTargetsDto, ImportedItemDto,
    ItemCandidateDto, ItemDetailDto, ItemSummaryDto, MediaSummaryDto, MetadataCacheDto,
    NsfwRescanDto, PlayHistoryDto, PluginDto, PluginEntryDto, PluginInvocationDto,
    PluginOverviewDto, PreviewRelatedDto, PreviewTagDto, ProgressDto, PullReportDto, PushReportDto,
    ResolveReportDto, ResourceRootDto, ScanSummaryDto, SettingsDto, SubjectPreviewDto,
    SubjectSearchHitDto, SyncQueueDto, SyncStatsDto, UpdateCheckDto,
};
use crate::dto::{PlayerChapterDto, PlayerStateDto, PlayerStatsDto, PlayerTrackDto};
use crate::error::{ApiResult, AppError};
use crate::playback::{EmbeddedPlayer, EmbeddedSessionInfo};
use crate::player_settings::{
    base_mpv_options, diff_extra_args, mpv_config, normalize_player_settings, parse_extra_args,
    PlayerSettings, PlayerSettingsUpdate,
};
use crate::settings::{
    AppSettings, BangumiConfigInput, PlaybackMode, ResourceRoot, SettingsInput, SettingsService,
    DEFAULT_BANGUMI_REDIRECT_URI,
};

/// 组合根：按 plan.md 3.1 装配各模块，并作为唯一对外入口。
///
/// 依赖方向恒为 app-services → 功能 crate → library-core；
/// 功能 crate 之间没有任何直接依赖，只通过 library-core 的事件与 trait 协作。
/// 播放后端选择：清空播放器路径时用系统默认关联程序。
#[derive(Debug, Clone, PartialEq, Eq)]
enum PlayerBackendChoice {
    /// 内嵌 libmpv（单会话，pid=0）。
    Embedded,
    System,
    /// 用户指定的播放器：可执行文件 + 参数模板。
    External(PathBuf, String),
}

impl PlayerBackendChoice {
    fn from_settings(settings: &AppSettings) -> Self {
        match settings.playback_mode {
            PlaybackMode::Embedded => Self::Embedded,
            PlaybackMode::External => match &settings.player_path {
                Some(path) => {
                    let template = settings
                        .player_args
                        .clone()
                        .unwrap_or_else(|| crate::settings::DEFAULT_PLAYER_ARGS.to_owned());
                    Self::External(path.clone(), template)
                }
                None => Self::System,
            },
        }
    }
}

pub struct Services {
    db: Arc<Db>,
    bus: Arc<EventBus>,
    repo: Arc<SqliteRepository>,
    progress: Arc<SqliteProgressRepository>,
    history: Arc<SqlitePlayHistoryRepository>,
    sync_queue: Arc<SqliteSyncQueueRepository>,
    conflicts: Arc<SqliteConflictRepository>,
    metadata_index: Arc<SqliteMetadataIndexRepository>,
    file_metadata: Arc<SqliteFileMetadataRepository>,
    client: Arc<dyn BangumiClient>,
    sync_engine: Arc<SyncEngine>,
    token_store: Arc<dyn TokenStore>,
    config_provider: Arc<dyn SyncConfigProvider>,
    settings: SettingsService,
    plugins: Arc<SqlitePluginRegistryRepository>,
    /// 默认插件目录（设置未自定义时使用）。
    default_plugins_dir: PathBuf,
    /// 数据根目录：数据库、插件、分类封面的父目录。
    data_root: PathBuf,
    /// 缓存根目录：日志与元数据缓存；便携模式下与 `data_root` 相同。
    cache_root: PathBuf,
    /// 能力插件的 WASM 沙箱运行时（引擎复用，模块每次调用按需编译）。
    plugin_runtime: CapabilityRuntime,
    anime: AnimeScanner,
    game: GameScanner,
    video: VideoScanner,
    launcher: Arc<Launcher>,
    player: Arc<Player>,
    /// 当前注入给 player 的播放器路径，用于判断是否需要替换后端。
    player_backend_path: Mutex<Option<PlayerBackendChoice>>,
    /// 内嵌 libmpv 播放器业务接口（惰性加载 DLL）。
    embedded: Arc<dyn EmbeddedPlayer>,
    /// 与 `embedded` 指向同一实例的 `PlayerBackend` 句柄（供 Player 管理会话）。
    embedded_backend: Arc<dyn PlayerBackend>,
    /// 当前/最近一次内嵌播放会话的业务标识（用于统一事件与上一集/下一集）。
    embedded_session: Mutex<Option<EmbeddedSessionInfo>>,
    /// 进度条预览帧生成器（首次拖动时惰性创建，独立无窗口 libmpv 句柄）。
    thumbnailer: Mutex<Option<player_adapter::MpvThumbnailer>>,
    /// 文件元数据探测 / 封面缩略图生成器（首次探测时惰性创建，独立无窗口 libmpv 句柄）。
    inspector: Mutex<Option<player_adapter::FileInspector>>,
    /// 目录删除后端；生产用系统回收站，测试注入不写回收站的实现。
    remover: Arc<dyn FolderRemover>,
}

/// 用本地设置实现 OAuth 配置来源，供 bangumi-sync 在刷新 token 时读取。
struct SettingsSyncConfig {
    settings: SettingsService,
}

/// 把 Services 的只读能力与事件总线暴露给 WASM 沙箱。
///
/// 权限判定在 plugin-host 的导入实现里先做一次；这里复用 `plugin_emit`，
/// 由服务层再校验一次权限与事件名，避免插件绕过清单约束。
struct ServicesBridge {
    services: Arc<Services>,
    id: String,
}

impl HostBridge for ServicesBridge {
    fn read_items(&self) -> Result<String, String> {
        let items = self
            .services
            .list_items(None)
            .map_err(|err| err.to_string())?;
        serde_json::to_string(&items).map_err(|err| err.to_string())
    }

    fn emit(&self, name: &str, payload: &str) -> Result<(), String> {
        let value: serde_json::Value =
            serde_json::from_str(payload).map_err(|err| err.to_string())?;
        self.services
            .plugin_emit(&self.id, name, value)
            .map_err(|err| err.to_string())
    }
}

impl SyncConfigProvider for SettingsSyncConfig {
    fn oauth_config(&self) -> SyncOpResult<OAuthConfig> {
        let config = self
            .settings
            .bangumi_config()
            .map_err(|err| bangumi_sync::SyncError::Internal(err.to_string()))?
            .ok_or(bangumi_sync::SyncError::NotAuthorized)?;
        Ok(OAuthConfig {
            client_id: config.client_id,
            client_secret: config.client_secret,
            redirect_uri: config.redirect_uri,
        })
    }

    fn proxy(&self) -> Option<String> {
        // 显式配置优先；否则自动探测环境变量 / Windows 系统代理。
        let explicit = self
            .settings
            .bangumi_config()
            .ok()
            .flatten()
            .and_then(|config| config.proxy);
        explicit.or_else(bangumi_sync::proxy::resolve_proxy)
    }
}

impl Services {
    /// 生产构造：token 存 Windows 凭据管理器，API 走真实网络客户端。
    ///
    /// 缓存目录取历史默认值；应用启动请用 [`Services::new_with_cache_root`]，
    /// 由 `app_dirs` 决定数据与缓存的真实位置。
    pub fn new(db_path: &Path) -> ApiResult<Self> {
        Self::build(db_path, Arc::new(KeyringTokenStore::hashita()), None)
    }

    /// 指定缓存根目录的生产构造（便携模式与回退模式都走这里）。
    pub fn new_with_cache_root(db_path: &Path, cache_root: &Path) -> ApiResult<Self> {
        Self::build_full(
            db_path,
            cache_root,
            Arc::new(KeyringTokenStore::hashita()),
            None,
            Arc::new(SystemRemover),
        )
    }

    /// 测试用：注入自定义客户端与内存 token 存储。
    pub fn with_client(db_path: &Path, client: Arc<dyn BangumiClient>) -> ApiResult<Self> {
        Self::build(db_path, Arc::new(InMemoryTokenStore::new()), Some(client))
    }

    fn build(
        db_path: &Path,
        token_store: Arc<dyn TokenStore>,
        injected: Option<Arc<dyn BangumiClient>>,
    ) -> ApiResult<Self> {
        Self::build_full(
            db_path,
            &crate::app_dirs::legacy_cache_root(),
            token_store,
            injected,
            Arc::new(SystemRemover),
        )
    }

    /// 测试专用：替换目录删除后端，避免 `cargo test` 往系统回收站写临时目录。
    #[doc(hidden)]
    pub fn build_with_remover(
        db_path: &Path,
        token_store: Arc<dyn TokenStore>,
        injected: Option<Arc<dyn BangumiClient>>,
        remover: Arc<dyn FolderRemover>,
    ) -> ApiResult<Self> {
        Self::build_full(
            db_path,
            &crate::app_dirs::legacy_cache_root(),
            token_store,
            injected,
            remover,
        )
    }

    fn build_full(
        db_path: &Path,
        cache_root: &Path,
        token_store: Arc<dyn TokenStore>,
        injected: Option<Arc<dyn BangumiClient>>,
        remover: Arc<dyn FolderRemover>,
    ) -> ApiResult<Self> {
        let adapter = Arc::new(EmbeddedMpvAdapter::new(MpvConfig::default()));
        let embedded: Arc<dyn EmbeddedPlayer> = adapter.clone();
        let embedded_backend: Arc<dyn PlayerBackend> = adapter;
        Self::build_full_with_embedded(
            db_path,
            cache_root,
            token_store,
            injected,
            remover,
            embedded,
            embedded_backend,
        )
    }

    fn build_full_with_embedded(
        db_path: &Path,
        cache_root: &Path,
        token_store: Arc<dyn TokenStore>,
        injected: Option<Arc<dyn BangumiClient>>,
        remover: Arc<dyn FolderRemover>,
        embedded: Arc<dyn EmbeddedPlayer>,
        embedded_backend: Arc<dyn PlayerBackend>,
    ) -> ApiResult<Self> {
        let data_root = db_path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let db = Arc::new(Db::open(db_path)?);
        db.migrate()?;

        let bus = Arc::new(EventBus::new());
        let repo = Arc::new(SqliteRepository::new(Arc::clone(&db)));
        let progress = Arc::new(SqliteProgressRepository::new(Arc::clone(&db)));
        let history = Arc::new(SqlitePlayHistoryRepository::new(Arc::clone(&db)));
        let sync_queue = Arc::new(SqliteSyncQueueRepository::new(Arc::clone(&db)));
        let conflicts = Arc::new(SqliteConflictRepository::new(Arc::clone(&db)));
        let metadata_index = Arc::new(SqliteMetadataIndexRepository::new(Arc::clone(&db)));
        let file_metadata = Arc::new(SqliteFileMetadataRepository::new(Arc::clone(&db)));
        let bindings: Arc<dyn GameBindingRepository> =
            Arc::new(SqliteGameBindingRepository::new(Arc::clone(&db)));
        let store = Arc::new(SqliteSettingsStore::new(Arc::clone(&db)));
        let settings = SettingsService::new(store, cache_root.join("metadata"));
        // 播放器设置中心：首次初始化引擎前先注入持久化配置（音频输出 / 解码 / 默认倍速 / 选项）。
        let saved_player_settings = match settings.load_player_settings() {
            Ok(settings) => settings,
            Err(err) => {
                tracing::warn!(error = %err, "读取播放器设置失败，使用默认配置");
                PlayerSettings::default()
            }
        };
        embedded.configure(mpv_config(&saved_player_settings));
        // 内置应用构建下清掉旧版本残留的用户凭据（不会有任何界面入口再改它）。
        match settings.purge_saved_bangumi_credentials() {
            Ok(true) => tracing::info!("已清理旧版本保存的 Bangumi 应用凭据（当前使用内置应用）"),
            Ok(false) => {}
            Err(err) => tracing::warn!(error = %err, "清理旧 Bangumi 凭据失败"),
        }
        let config_provider: Arc<dyn SyncConfigProvider> = Arc::new(SettingsSyncConfig {
            settings: settings.clone(),
        });
        let client: Arc<dyn BangumiClient> = match injected {
            Some(client) => client,
            None => Arc::new(BangumiHttpClient::new(
                Arc::clone(&token_store),
                Arc::clone(&config_provider),
            )?),
        };

        let sync_engine = Arc::new(SyncEngine::new(
            Arc::clone(&client),
            Arc::clone(&sync_queue) as Arc<dyn SyncQueueRepository>,
            Arc::clone(&conflicts) as Arc<dyn ConflictRepository>,
            Arc::clone(&repo) as Arc<dyn LibraryRepository>,
            Arc::clone(&progress) as Arc<dyn ProgressRepository>,
        ));

        let launcher = Arc::new(Launcher::new(bus.clone(), bindings));
        // 未配置播放器时注入指向空路径的后端；真正播放前会用设置里的路径替换它。
        // 未配置播放器时走系统默认关联程序，开箱即可播放。
        let placeholder: Arc<dyn PlayerBackend> = Arc::new(SystemDefaultPlayer::new());
        let player = Player::new(placeholder, progress.clone(), bus.clone());

        let plugins = Arc::new(SqlitePluginRegistryRepository::new(Arc::clone(&db)));
        let default_plugins_dir = data_root.join("plugins");
        if let Err(err) = std::fs::create_dir_all(&default_plugins_dir) {
            tracing::warn!(error = %err, root = %default_plugins_dir.display(), "创建插件目录失败");
        }

        let services = Self {
            db,
            bus,
            repo,
            progress,
            history,
            sync_queue,
            conflicts,
            metadata_index,
            file_metadata,
            client,
            sync_engine,
            token_store,
            config_provider,
            settings,
            plugins,
            default_plugins_dir,
            data_root,
            cache_root: cache_root.to_path_buf(),
            plugin_runtime: CapabilityRuntime::new()?,
            anime: AnimeScanner::new()?,
            game: GameScanner::new()?,
            video: VideoScanner::new(),
            launcher,
            player,
            player_backend_path: Mutex::new(None),
            embedded,
            embedded_backend,
            embedded_session: Mutex::new(None),
            thumbnailer: Mutex::new(None),
            inspector: Mutex::new(None),
            remover,
        };
        // 把插件根目录里已存在且清单合法的插件登记进注册表（默认禁用）。
        services.sync_discovered_plugins();
        Ok(services)
    }

    /// 启动游戏状态轮询与播放会话轮询。两者都是常驻任务，随应用退出结束。
    ///
    /// 这里用 Tauri 的全局运行时：在 setup 阶段（主线程）没有 tokio reactor，
    /// 直接 tokio::spawn 会 panic。
    pub fn spawn_background_tasks(self: &Arc<Self>) {
        tauri::async_runtime::spawn(Arc::clone(&self.launcher).run_monitor());
        tauri::async_runtime::spawn(Arc::clone(&self.player).run_monitor());
        // plan.md 6.6：启动后自动拉取一次云端数据（未授权时静默跳过）。
        tauri::async_runtime::spawn(Self::run_startup_pull(Arc::clone(self)));
        // 播放会话结束后把「看过这一集」写入推送队列。
        tauri::async_runtime::spawn(Self::run_progress_sync(Arc::clone(self)));
        // 内嵌播放器引擎事件 → 统一播放器事件 / 立即收尾进度。
        tauri::async_runtime::spawn(Self::run_player_events(Arc::clone(self)));
        // 0004 迁移之后，老库所有条目都是 unknown：启动时按已有缓存补判一次。
        tauri::async_runtime::spawn(Self::run_nsfw_backfill(Arc::clone(self)));
    }

    /// 老库的一次性成人内容补判（不联网，只读本地 subject.json）。
    ///
    /// 只跑一次：做完打标记，之后新增的绑定由 `cache_metadata` 触发判定覆盖。
    async fn run_nsfw_backfill(services: Arc<Self>) {
        if services.settings.nsfw_backfill_done() {
            return;
        }
        let worker = Arc::clone(&services);
        match tauri::async_runtime::spawn_blocking(move || worker.rescan_nsfw()).await {
            Ok(Ok(report)) => {
                tracing::info!(
                    adult = report.adult,
                    safe = report.safe,
                    unmatched = report.unmatched,
                    "启动补判成人内容标记完成"
                );
                if let Err(err) = services.settings.mark_nsfw_backfill_done() {
                    tracing::warn!(error = %err, "记录成人内容补判标记失败");
                }
            }
            Ok(Err(err)) => tracing::warn!(error = %err, "启动补判成人内容标记失败"),
            Err(err) => tracing::warn!(error = %err, "成人内容补判任务异常结束"),
        }
    }

    /// 会话结束时的入队：时长为 0 表示没看成，不推送。
    fn enqueue_session_progress(
        &self,
        item_id: &str,
        episode: u32,
        watched_seconds: u64,
    ) -> ApiResult<()> {
        if watched_seconds == 0 {
            return Ok(());
        }
        self.enqueue_progress(item_id, episode, watched_seconds)
    }

    /// 监听播放会话结束，把进度写进推送队列。
    ///
    /// 播放器 crate 不依赖同步队列（plan.md 3.2），所以这里订阅主干道事件再入队：
    /// 事件里已经带了集号、观看时长与结束原因，不需要再读库。
    async fn run_progress_sync(self: Arc<Self>) {
        let mut receiver = self.bus.subscribe();
        loop {
            match receiver.recv().await {
                Ok(event) => self.handle_progress_sync_event(event.as_ref()),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(skipped, "进度同步订阅落后，已跳过部分事件");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    }

    /// 统一播放结束事件 → 同步入队。
    ///
    /// - 内嵌播放器能区分结束原因：只有真正播到结尾（`eof`）才算完成并同步；
    ///   中途停止、切换下一集、错误退出只保留本地进度，不把短暂播放误判为看完。
    /// - 外部播放器只能感知进程退出，保持原有规则（看过时长 > 0 即入队），保证向后兼容。
    fn handle_progress_sync_event(&self, event: &AppEvent) {
        let AppEvent::PlayerPlaybackFinished {
            item_id,
            episode,
            watched_seconds,
            reason,
            embedded,
        } = event
        else {
            return;
        };
        // 内嵌播放加载失败且没有有效进度时不算一次观看：清掉 play_episode 开始时留下的空历史行，
        // 避免损坏文件在播放历史里长期显示「观看中 0 秒」。已有进度或完成的记录保持不动。
        if *embedded && reason == "error" {
            let no_progress = match self.progress.get(item_id, *episode, ProgressSource::Local) {
                Ok(Some(row)) => row.watched_seconds == 0 && !row.completed,
                Ok(None) => true,
                Err(_) => false,
            };
            if no_progress {
                if let Err(err) = self.history.remove(item_id, *episode) {
                    tracing::warn!(error = %err, item = %item_id, episode, "移除失败播放的历史失败");
                }
                tracing::debug!(item = %item_id, episode, "播放失败且无有效进度，不记录播放历史");
                return;
            }
        }
        // 中途停止、切集、错误退出与 EOF 都算「播过这一集」，刷新历史最近播放时间；
        // 完成状态不写在这里，由 progress.completed（EOF 时置位）统一提供。
        if let Err(err) = self.history.touch(item_id, *episode) {
            tracing::warn!(error = %err, item = %item_id, episode, "刷新播放历史失败");
        }
        if *embedded && reason != "eof" {
            tracing::debug!(
                item = %item_id,
                episode,
                reason = %reason,
                "内嵌播放未以 EOF 结束，不进入完成同步"
            );
            return;
        }
        if let Err(err) = self.enqueue_session_progress(item_id, *episode, *watched_seconds) {
            tracing::warn!(error = %err, item = %item_id, "播放结束入队失败");
        }
    }

    /// 启动拉取：等界面就绪几秒后执行一次；未授权或无绑定条目时仅记录日志。
    async fn run_startup_pull(self: Arc<Self>) {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        if !self.client.is_authorized() {
            tracing::info!("未授权 Bangumi，跳过启动拉取");
            return;
        }
        // 先无条件续期：Bangumi 的 access/refresh token 都是 7 天且一起轮换，
        // 只在临近过期才刷新会让 refresh token 一路老化，用户隔一周再开就要重新授权。
        match self.client.force_refresh().await {
            Ok(()) => tracing::info!("Bangumi token 已续期"),
            Err(bangumi_sync::SyncError::NotAuthorized) => {
                tracing::warn!("Bangumi 授权已失效，需要用户重新授权");
                return;
            }
            // 网络/代理问题不该打断启动，沿用现有 token 继续尝试拉取。
            Err(err) => tracing::warn!(error = %err, "启动续期失败，沿用现有 token"),
        }
        match self.pull_all().await {
            Ok(report) => tracing::info!(
                scanned = report.scanned_items,
                conflicts = report.conflicts,
                imported_progress = report.imported_progress,
                "启动拉取完成"
            ),
            Err(err) => tracing::warn!(error = %err, "启动拉取失败"),
        }
    }

    pub fn bus(&self) -> &EventBus {
        &self.bus
    }

    pub fn db_path(&self) -> Option<PathBuf> {
        self.db.path().map(Path::to_path_buf)
    }

    pub fn get_settings(&self) -> ApiResult<SettingsDto> {
        Ok(self.settings_to_dto(self.settings.load()?))
    }

    pub fn save_settings(&self, input: &SettingsInput) -> ApiResult<SettingsDto> {
        let saved = self.settings.save(input)?;
        // 播放器路径或参数变化立即生效：下次播放用新后端，无需重启应用。
        // 清空路径表示回到「系统默认播放器」。
        let choice = PlayerBackendChoice::from_settings(&saved);
        self.ensure_player_backend(choice)?;
        tracing::info!(
            anime = ?saved.anime_root,
            game = ?saved.game_root,
            cache = %saved.metadata_cache_dir.display(),
            player = ?saved.player_path,
            args = ?saved.player_args,
            playback_mode = saved.playback_mode.as_str(),
            "设置已更新"
        );
        // 插件目录可能变化：重新扫描并登记（best-effort）。
        self.sync_discovered_plugins();
        Ok(self.settings_to_dto(saved))
    }

    /// 后台执行「扫描 → 自动匹配」，不阻塞设置保存的返回。
    ///
    /// 由命令层在「资源根目录发生变化」后调用：用户加完根目录就想直接看到条目。
    pub(crate) fn spawn_auto_import(self: &Arc<Self>) {
        let services = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let scan_owner = Arc::clone(&services);
            let scanned = tauri::async_runtime::spawn_blocking(move || scan_owner.scan()).await;
            match scanned {
                Ok(Ok(summary)) => tracing::info!(
                    created = summary.total_created,
                    updated = summary.total_updated,
                    "自动导入：扫描完成"
                ),
                Ok(Err(err)) => {
                    tracing::warn!(error = %err, "自动导入：扫描失败");
                    return;
                }
                Err(err) => {
                    tracing::warn!(error = %err, "自动导入：扫描任务异常");
                    return;
                }
            }
            if !services.client.is_authorized() {
                tracing::info!("自动导入：未授权，跳过自动匹配");
                return;
            }
            match services.auto_match_and_pull().await {
                Ok(report) => tracing::info!(
                    bound = report.bound,
                    unmatched = report.unmatched.len(),
                    "自动导入：匹配完成"
                ),
                Err(err) => tracing::warn!(error = %err, "自动导入：匹配失败"),
            }
        });
    }

    /// 扫描两个根目录。已配置的根目录才会被扫描，未配置的给出提示而不是报错。
    pub fn scan(&self) -> ApiResult<ScanSummaryDto> {
        // 先清掉磁盘上已经不存在的资源目录，避免每次扫描都对着死路径报错。
        let removed_roots = self.settings.prune_missing_roots()?;
        let settings = self.settings.load()?;
        let mut messages = Vec::new();
        let mut anime_report: Option<ScanReport> = None;
        let mut game_report: Option<ScanReport> = None;
        let mut video_report: Option<ScanReport> = None;

        if !removed_roots.is_empty() {
            messages.push(format!(
                "已移除 {} 个不存在的资源目录：{}",
                removed_roots.len(),
                removed_roots.join("、")
            ));
        }

        if settings.resource_roots.is_empty() {
            messages.push("尚未配置资源目录，已跳过扫描".to_owned());
        }

        // 逐个根目录扫描：根之间允许重叠，条目按（目录 + 过滤器）唯一，
        // 同一目录被两个根扫到只会更新，不会重复建条目。
        for root in &settings.resource_roots {
            let root_text = root.path.to_string_lossy().to_string();
            let kind = root.kind;
            self.bus.publish(AppEvent::ScannerJobStarted {
                kind,
                root: root_text.clone(),
            });
            let result = match kind {
                ItemKind::Anime => {
                    self.anime
                        .scan(&root.path, self.repo.as_ref(), self.bus.as_ref())
                }
                ItemKind::Game => self
                    .game
                    .scan(&root.path, self.repo.as_ref(), self.bus.as_ref()),
                ItemKind::Video => {
                    self.video
                        .scan(&root.path, self.repo.as_ref(), self.bus.as_ref())
                }
            };
            match result {
                Ok(report) => {
                    self.bus.publish(AppEvent::ScannerJobFinished {
                        kind,
                        root: root_text,
                        created: report.created,
                        updated: report.updated,
                        unchanged: report.unchanged,
                    });
                    let slot = match kind {
                        ItemKind::Anime => &mut anime_report,
                        ItemKind::Game => &mut game_report,
                        ItemKind::Video => &mut video_report,
                    };
                    merge_scan_report(slot, report);
                }
                Err(err) => {
                    let label = kind_label(kind);
                    let message = format!("{label}扫描失败（{root_text}）：{err}");
                    tracing::warn!(error = %err, root = %root_text, "扫描失败");
                    self.bus.publish(AppEvent::ScannerJobFailed {
                        kind,
                        root: root_text,
                        message: message.clone(),
                    });
                    messages.push(message);
                }
            }
        }

        let total_created = anime_report.as_ref().map_or(0, |r| r.created)
            + game_report.as_ref().map_or(0, |r| r.created)
            + video_report.as_ref().map_or(0, |r| r.created);
        let total_updated = anime_report.as_ref().map_or(0, |r| r.updated)
            + game_report.as_ref().map_or(0, |r| r.updated)
            + video_report.as_ref().map_or(0, |r| r.updated);
        let total_unchanged = anime_report.as_ref().map_or(0, |r| r.unchanged)
            + game_report.as_ref().map_or(0, |r| r.unchanged)
            + video_report.as_ref().map_or(0, |r| r.unchanged);

        // 扫描会 prune 掉失效条目，分类归属按身份键记，可能因此留下孤儿。
        self.prune_category_links();

        Ok(ScanSummaryDto {
            anime: anime_report,
            game: game_report,
            video: video_report,
            total_created,
            total_updated,
            total_unchanged,
            messages,
        })
    }

    /// 读取已缓存的条目文件元数据（不触发探测；快速路径）。
    pub fn get_file_metadata(&self, item_id: &str) -> ApiResult<Vec<crate::dto::FileMetadataDto>> {
        let _ = self.require_item(item_id)?;
        self.file_metadata_dtos(item_id)
    }

    fn file_metadata_dtos(&self, item_id: &str) -> ApiResult<Vec<crate::dto::FileMetadataDto>> {
        let records = self.file_metadata.list_by_item(item_id)?;
        let history = self.history.list_for_item(item_id)?;
        let watched: HashMap<String, String> = history
            .into_iter()
            .map(|entry| (entry.file_name, entry.updated_at))
            .collect();
        Ok(records
            .into_iter()
            .map(|record| {
                let has_thumbnail = record
                    .thumbnail_path
                    .as_deref()
                    .is_some_and(|path| Path::new(path).is_file());
                crate::dto::FileMetadataDto {
                    last_watched_at: watched.get(&record.file_name).cloned(),
                    file_name: record.file_name,
                    size_bytes: record.size_bytes,
                    modified_ms: record.modified_ms,
                    duration_ms: record.duration_ms,
                    width: record.width,
                    height: record.height,
                    container: record.container,
                    video_codec: record.video_codec,
                    audio_codec: record.audio_codec,
                    audio_channels: record.audio_channels,
                    fps: record.fps,
                    has_thumbnail,
                }
            })
            .collect())
    }

    /// 后台补齐条目内缺失/过期的文件元数据（无窗口 libmpv 逐条探测后写入缓存）。
    ///
    /// 已按 (size_bytes, modified_ms) 命中缓存的文件跳过；探测失败也写入空结果避免反复重试。
    pub fn probe_item_files(&self, item_id: &str) -> ApiResult<Vec<crate::dto::FileMetadataDto>> {
        let item = self.require_item(item_id)?;
        if item.kind == ItemKind::Game {
            return Ok(Vec::new());
        }
        let folder = PathBuf::from(&item.folder_path);
        let probe = self.probe_result(&item)?;
        let cached: HashMap<String, _> = self
            .file_metadata
            .list_by_item(&item.id)?
            .into_iter()
            .map(|record| (record.file_name.clone(), record))
            .collect();

        for file in &probe.files {
            let path = folder.join(&file.name);
            let Ok(meta) = std::fs::metadata(&path) else {
                continue;
            };
            let size_bytes = meta.len();
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as i64);
            if let Some(record) = cached.get(&file.name) {
                // 旧版探测在换文件时失败只写了空结果/半截字段：必须核心字段齐全才视为有效缓存。
                let complete = record.duration_ms.is_some()
                    && record.width.is_some()
                    && record.height.is_some()
                    && record.container.is_some()
                    && record.video_codec.is_some()
                    && record.fps.is_some()
                    && (record.audio_codec.is_none() || record.audio_channels.is_some());
                if record.size_bytes == size_bytes && record.modified_ms == modified_ms && complete
                {
                    continue;
                }
            }
            let info = match self.inspect_media(&path) {
                Ok(info) => info,
                Err(err) => {
                    tracing::debug!(path = %path.display(), error = %err, "探测文件元数据失败");
                    player_adapter::MediaInfo::default()
                }
            };
            let record = NewFileMeta {
                item_id: item.id.clone(),
                file_name: file.name.clone(),
                size_bytes,
                modified_ms,
                duration_ms: info.duration_ms,
                width: info.width,
                height: info.height,
                container: info.container,
                video_codec: info.video_codec,
                audio_codec: info.audio_codec,
                audio_channels: info.audio_channels,
                fps: info.fps,
                thumbnail_path: None,
            };
            if let Err(err) = self.file_metadata.upsert(&record) {
                tracing::warn!(error = %err, file = %file.name, "写入文件元数据缓存失败");
            }
        }
        let names: Vec<String> = probe.files.iter().map(|file| file.name.clone()).collect();
        if let Err(err) = self.file_metadata.retain_files(&item.id, &names) {
            tracing::warn!(error = %err, item = %item.id, "清理过期文件元数据缓存失败");
        }
        self.file_metadata_dtos(&item.id)
    }

    fn inspect_media(&self, path: &Path) -> ApiResult<player_adapter::MediaInfo> {
        let mut guard = self
            .inspector
            .lock()
            .map_err(|_| AppError::Internal("媒体探测状态不可用".to_owned()))?;
        if guard.is_none() {
            let dll_path = match self.embedded.engine_handle() {
                Some(engine) => engine.dll_path().to_path_buf(),
                None => player_adapter::resolve_libmpv_path(&MpvConfig::default())
                    .map_err(AppError::Player)?,
            };
            let created =
                player_adapter::FileInspector::new(&dll_path).map_err(AppError::Player)?;
            *guard = Some(created);
        }
        guard
            .as_ref()
            .ok_or_else(|| AppError::Internal("媒体探测引擎不可用".to_owned()))?
            .inspect(path)
            .map_err(AppError::Player)
    }

    /// 读取条目文件清单视图配置（表头显隐/顺序/排序；JSON 存在当前条目库设置里）。
    pub fn get_file_view_config(&self) -> ApiResult<Option<serde_json::Value>> {
        let Some(raw) = self.settings.get_raw_value(setting_keys::ITEM_FILES_VIEW)? else {
            return Ok(None);
        };
        match serde_json::from_str::<serde_json::Value>(&raw) {
            Ok(value) => Ok(Some(value)),
            Err(err) => {
                tracing::warn!(error = %err, "文件清单视图配置解析失败，按默认处理");
                Ok(None)
            }
        }
    }

    pub fn save_file_view_config(&self, config: &serde_json::Value) -> ApiResult<()> {
        let raw = serde_json::to_string(config)
            .map_err(|err| AppError::Internal(format!("序列化文件清单配置失败：{err}")))?;
        if raw.len() > 64 * 1024 {
            return Err(AppError::Validation(
                "文件清单视图配置过大（上限 64KB）".to_owned(),
            ));
        }
        self.settings
            .set_raw_value(setting_keys::ITEM_FILES_VIEW, &raw)?;
        Ok(())
    }

    /// 条目对应 Bangumi 剧集标题（封面模式用；绑定条目查询并缓存，未绑定/本地视频/未授权返回空）。
    pub async fn item_episode_titles(
        &self,
        item_id: &str,
    ) -> ApiResult<Vec<crate::dto::EpisodeTitleDto>> {
        let item = self.require_item(item_id)?;
        if item.kind != ItemKind::Anime {
            return Ok(Vec::new());
        }
        let Some(subject_id) = item.bangumi_subject_id else {
            return Ok(Vec::new());
        };
        let settings = self.settings.load()?;
        let cache = MetadataCache::new(settings.metadata_cache_dir);
        let episodes = if let Some(cached) = cache.load_episodes(subject_id) {
            cached
        } else if self.client.is_authorized() {
            cache
                .ensure_episodes(self.client.as_ref(), subject_id)
                .await
                .unwrap_or_else(|err| {
                    tracing::warn!(error = %err, subject = subject_id, "拉取剧集标题失败");
                    Vec::new()
                })
        } else {
            Vec::new()
        };
        Ok(episodes
            .into_iter()
            .map(|entry| crate::dto::EpisodeTitleDto {
                episode: entry.episode,
                title: entry.title,
            })
            .collect())
    }

    /// 文件封面缩略图（JPEG data URL，取时长 20% 处画面）：首次生成后缓存到元数据缓存目录的 thumbnails 下。
    pub fn item_file_thumbnail(&self, item_id: &str, file_name: &str) -> ApiResult<Option<String>> {
        let item = self.require_item(item_id)?;
        if item.kind == ItemKind::Game {
            return Ok(None);
        }
        let folder = PathBuf::from(&item.folder_path);
        let target = folder.join(file_name);
        if !target.is_file() {
            return Err(AppError::Validation(format!(
                "文件不存在：{}",
                target.display()
            )));
        }
        // 仅允许条目探测结果里的文件名，避免路径越界。
        let probe = self.probe_result(&item)?;
        if !probe.files.iter().any(|file| file.name == file_name) {
            return Err(AppError::Validation("文件不在条目文件清单内".to_owned()));
        }
        let meta = std::fs::metadata(&target).ok();
        let size_bytes = meta.as_ref().map(|value| value.len()).unwrap_or(0);
        let modified_ms = meta
            .as_ref()
            .and_then(|value| value.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as i64);
        // 版本前缀让取帧策略变更后不会命中旧缓存（当前：时长 20% 处）。
        let cache_name = format!(
            "{:016x}.jpg",
            fnv1a64(format!("v2-20pct|{file_name}|{size_bytes}|{modified_ms:?}").as_bytes())
        );
        let settings = self.settings.load()?;
        let dir = settings
            .metadata_cache_dir
            .join("thumbnails")
            .join(&item.id);
        let output = dir.join(&cache_name);
        if !output.is_file() {
            let duration_ms = self
                .file_metadata
                .list_by_item(&item.id)?
                .into_iter()
                .find(|record| record.file_name == file_name)
                .and_then(|record| record.duration_ms)
                .or_else(|| {
                    self.inspect_media(&target)
                        .ok()
                        .and_then(|info| info.duration_ms)
                });
            let time_seconds = duration_ms
                .map(|ms| (ms as f64 / 1000.0 * 0.20).max(0.0))
                .unwrap_or(0.0);
            if let Err(err) = self.snapshot_media(&target, time_seconds, &output) {
                tracing::debug!(path = %target.display(), error = %err, "生成文件缩略图失败");
                return Ok(None);
            }
            let _ =
                self.file_metadata
                    .set_thumbnail(&item.id, file_name, &output.to_string_lossy());
        }
        let bytes = std::fs::read(&output)
            .map_err(|err| AppError::Internal(format!("读取缩略图失败：{err}")))?;
        if bytes.is_empty() {
            return Ok(None);
        }
        Ok(Some(crate::cover::data_url(&bytes)))
    }

    fn snapshot_media(&self, media: &Path, time_seconds: f64, output: &Path) -> ApiResult<()> {
        let mut guard = self
            .inspector
            .lock()
            .map_err(|_| AppError::Internal("媒体探测状态不可用".to_owned()))?;
        if guard.is_none() {
            let dll_path = match self.embedded.engine_handle() {
                Some(engine) => engine.dll_path().to_path_buf(),
                None => player_adapter::resolve_libmpv_path(&MpvConfig::default())
                    .map_err(AppError::Player)?,
            };
            let created =
                player_adapter::FileInspector::new(&dll_path).map_err(AppError::Player)?;
            *guard = Some(created);
        }
        guard
            .as_ref()
            .ok_or_else(|| AppError::Internal("媒体探测引擎不可用".to_owned()))?
            .snapshot_to(media, time_seconds, output)
            .map_err(AppError::Player)
    }

    pub fn list_items(&self, kind: Option<ItemKind>) -> ApiResult<Vec<ItemSummaryDto>> {
        let items = self.repo.list_items(kind)?;
        Ok(items.iter().map(|item| self.to_summary(item)).collect())
    }

    /// 条目级自动连播开关：None 按类型默认（动画开、本地视频关）。
    pub fn item_auto_next_enabled(&self, item_id: &str) -> ApiResult<bool> {
        let item = self.require_item(item_id)?;
        Ok(auto_next_enabled(&item))
    }

    /// 设置条目级自动连播开关（持久化在条目库，和表头偏好一样属于数据目录）。
    pub fn set_item_auto_next(&self, item_id: &str, enabled: bool) -> ApiResult<bool> {
        let item = self.repo.set_auto_next(item_id, Some(enabled))?;
        tracing::info!(item = %item.id, enabled, "已更新条目自动连播设置");
        Ok(auto_next_enabled(&item))
    }

    pub fn get_item(&self, id: &str) -> ApiResult<ItemDetailDto> {
        let item = self.require_item(id)?;
        let probe = self.probe(&item);
        Ok(ItemDetailDto {
            item: summary_from(&item, &probe),
            files: probe.files,
        })
    }

    /// 软件用到的全部目录：软件自身一类、资源根目录另一类。
    ///
    /// 只读不写；不存在的目录也返回（`exists=false`），让用户知道该去哪建。
    pub fn app_folders(&self) -> ApiResult<Vec<AppFolderDto>> {
        let settings = self.settings.load()?;
        let plugins_dir = settings
            .plugins_dir
            .clone()
            .unwrap_or_else(|| self.default_plugins_dir.clone());
        let data_dir = self
            .db
            .path()
            .and_then(|path| path.parent())
            .map(Path::to_path_buf);

        let mut rows: Vec<(String, String, &'static str, PathBuf)> = Vec::new();
        if let Some(dir) = data_dir {
            rows.push((
                "data".to_owned(),
                "数据目录（数据库）".to_owned(),
                "app",
                dir,
            ));
        }
        rows.push((
            "logs".to_owned(),
            "日志目录".to_owned(),
            "app",
            self.cache_root.join("logs"),
        ));
        rows.push((
            "metadata".to_owned(),
            "元数据缓存".to_owned(),
            "app",
            settings.metadata_cache_dir.clone(),
        ));
        rows.push((
            "plugins".to_owned(),
            "插件目录".to_owned(),
            "app",
            plugins_dir,
        ));
        rows.push((
            "covers".to_owned(),
            "分类封面".to_owned(),
            "app",
            self.category_cover_dir(),
        ));
        // 每个资源根都列出来；key 带上序号，避免重名目录在同一份列表里撞键。
        for (index, root) in settings.resource_roots.iter().enumerate() {
            let label = root
                .path
                .file_name()
                .map(|name| name.to_string_lossy().to_string())
                .unwrap_or_else(|| root.path.to_string_lossy().to_string());
            rows.push((
                format!("{}-{}", root.kind.as_str(), index),
                format!(
                    "{}根目录：{label}",
                    if root.kind == ItemKind::Anime {
                        "动画"
                    } else {
                        "游戏"
                    }
                ),
                "resource",
                root.path.clone(),
            ));
        }

        Ok(rows
            .into_iter()
            .map(|(key, label, kind, path)| AppFolderDto {
                key,
                label,
                exists: path.is_dir(),
                path: path.to_string_lossy().to_string(),
                kind: kind.to_owned(),
            })
            .collect())
    }

    /// 用资源管理器打开一个目录（只接受已存在的目录）。
    pub fn open_folder(&self, path: &str) -> ApiResult<()> {
        let dir = PathBuf::from(path.trim());
        if !dir.is_dir() {
            return Err(AppError::Validation(format!(
                "目录不存在：{}",
                dir.display()
            )));
        }
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|err| AppError::Internal(format!("打开资源管理器失败：{err}")))?;
        Ok(())
    }

    /// 全局开关：是否隐藏成人内容。返回最新设置，前端据此刷新两处界面。
    pub fn set_hide_nsfw(&self, hide: bool) -> ApiResult<SettingsDto> {
        self.settings.set_hide_nsfw(hide)?;
        Ok(self.settings_to_dto(self.settings.load()?))
    }

    // ---- 用户自定义分类 ----

    /// 清理配置里已不存在的资源目录（只改配置，不删任何文件）；返回被移除的路径。
    pub fn prune_resource_roots(&self) -> ApiResult<Vec<String>> {
        let removed = self.settings.prune_missing_roots()?;
        if !removed.is_empty() {
            tracing::info!(count = removed.len(), "已移除不存在的资源目录");
        }
        Ok(removed)
    }

    /// 平铺返回全部分类（含层级与条目数），树结构由前端按 `parentId` 组。
    pub fn list_categories(&self) -> ApiResult<Vec<CategoryDto>> {
        self.category_dtos()
    }

    /// 探测资源根下的分类候选目录（根目录本身是一级分类）。
    pub fn detect_category_dirs(&self) -> ApiResult<Vec<CategoryDirRootDto>> {
        let settings = self.settings.load()?;
        let library = self.repo.list_items(None)?;
        Ok(category_import::detect(&settings.resource_roots, &library))
    }

    /// 把用户勾选的目录批量建成分类，并把目录下已有条目归类。
    pub fn import_category_dirs(
        &self,
        items: &[CategoryImportItemDto],
    ) -> ApiResult<CategoryImportResultDto> {
        let library = self.repo.list_items(None)?;
        category_import::import(self.repo.as_ref(), items, &library)
    }

    pub fn create_category(
        &self,
        name: &str,
        parent_id: Option<&str>,
    ) -> ApiResult<Vec<CategoryDto>> {
        self.repo.create_category(name, parent_id)?;
        self.category_dtos()
    }

    pub fn rename_category(&self, id: &str, name: &str) -> ApiResult<Vec<CategoryDto>> {
        self.repo.rename_category(id, name)?;
        self.category_dtos()
    }

    pub fn move_category(
        &self,
        id: &str,
        parent_id: Option<&str>,
        sort_order: Option<i64>,
    ) -> ApiResult<Vec<CategoryDto>> {
        self.repo.move_category(id, parent_id, sort_order)?;
        self.category_dtos()
    }

    /// 拖拽插入排序：放到目标卡左/右边缘时调用，插入后与目标同级且紧邻。
    pub fn move_category_beside(
        &self,
        id: &str,
        target_id: &str,
        after: bool,
    ) -> ApiResult<Vec<CategoryDto>> {
        self.repo.move_category_beside(id, target_id, after)?;
        self.category_dtos()
    }

    /// 删除分类。子分类与归属级联清理，条目与磁盘文件不受影响；
    /// 被删掉的分类（含其子树）的自定义封面副本一并清理。
    pub fn delete_category(&self, id: &str) -> ApiResult<Vec<CategoryDto>> {
        let categories = self.repo.list_categories()?;
        let mut doomed: HashSet<String> = HashSet::new();
        doomed.insert(id.to_owned());
        // 深度有限（≤5），逐层扩散足够，不必写递归。
        loop {
            let before = doomed.len();
            for category in &categories {
                if let Some(parent) = &category.parent_id {
                    if doomed.contains(parent) {
                        doomed.insert(category.id.clone());
                    }
                }
            }
            if doomed.len() == before {
                break;
            }
        }
        let covers: Vec<String> = categories
            .iter()
            .filter(|category| doomed.contains(&category.id))
            .filter_map(|category| category.cover_path.clone())
            .collect();

        self.repo.delete_category(id)?;

        for path in covers {
            if let Err(err) = std::fs::remove_file(&path) {
                tracing::debug!(path = %path, error = %err, "删除分类封面副本失败");
            }
        }
        self.category_dtos()
    }

    /// 同级排序：`delta` 为 -1 上移、1 下移。
    pub fn swap_category_order(&self, id: &str, delta: i64) -> ApiResult<Vec<CategoryDto>> {
        self.repo.swap_order(id, delta)?;
        self.category_dtos()
    }

    /// 批量把条目挂到分类下（拖拽 / 多选都走这里）。
    pub fn assign_items(
        &self,
        category_id: &str,
        item_ids: &[String],
    ) -> ApiResult<Vec<CategoryDto>> {
        let keys = self.keys_for_items(item_ids)?;
        if !keys.is_empty() {
            self.repo.assign_items(category_id, &keys)?;
        }
        self.category_dtos()
    }

    pub fn unassign_items(
        &self,
        category_id: &str,
        item_ids: &[String],
    ) -> ApiResult<Vec<CategoryDto>> {
        let keys = self.keys_for_items(item_ids)?;
        if !keys.is_empty() {
            self.repo.unassign_items(category_id, &keys)?;
        }
        self.category_dtos()
    }

    /// 详情页用：整体替换某个条目的分类集合。
    pub fn set_item_categories(
        &self,
        item_id: &str,
        category_ids: &[String],
    ) -> ApiResult<Vec<CategoryDto>> {
        let item = self.require_item(item_id)?;
        let key = category_item_key(&item.folder_path, item.file_filter.as_deref());
        self.repo.set_item_categories(&key, category_ids)?;
        self.category_dtos()
    }

    /// 分类层里的条目：只查库，不逐条探测目录（与抽屉候选同一套轻量数据）。
    pub fn list_category_items(&self, category_id: &str) -> ApiResult<Vec<ItemCandidateDto>> {
        let items = self.repo.list_items_in_category(category_id)?;
        Ok(items.into_iter().map(candidate_from).collect())
    }

    /// 分类内条目排序：把 `item_id` 插到 `target_id` 的前面或后面。
    pub fn move_category_item(
        &self,
        category_id: &str,
        item_id: &str,
        target_id: &str,
        after: bool,
    ) -> ApiResult<Vec<ItemCandidateDto>> {
        let item = self.require_item(item_id)?;
        let target = self.require_item(target_id)?;
        let key = category_item_key(&item.folder_path, item.file_filter.as_deref());
        let target_key = category_item_key(&target.folder_path, target.file_filter.as_deref());
        self.repo
            .move_category_item_beside(category_id, &key, &target_key, after)?;
        self.list_category_items(category_id)
    }

    /// 待归类抽屉的候选：只查库，不探测目录。
    ///
    /// 排除的是「该分类**直接**收录的条目」，按身份键比较而不是 id；
    /// `category_id` 为 None（根层）时返回全部条目。
    pub fn list_category_candidates(
        &self,
        category_id: Option<&str>,
    ) -> ApiResult<Vec<ItemCandidateDto>> {
        let items = self.repo.list_items(None)?;
        let excluded: HashSet<String> = match category_id {
            Some(id) => self
                .repo
                .list_items_in_category(id)?
                .iter()
                .map(|item| category_item_key(&item.folder_path, item.file_filter.as_deref()))
                .collect(),
            None => HashSet::new(),
        };
        Ok(items
            .into_iter()
            .filter(|item| {
                let key = category_item_key(&item.folder_path, item.file_filter.as_deref());
                !excluded.contains(&key)
            })
            .map(candidate_from)
            .collect())
    }

    /// 没有归入任何分类的条目（分类页「未分类」节点用）。
    pub fn list_uncategorized_items(&self) -> ApiResult<Vec<ItemCandidateDto>> {
        // item_ids_by_category 给的是条目 id（不是 folder|filter 键）。
        let linked: HashSet<String> = self
            .repo
            .item_ids_by_category()?
            .into_values()
            .flatten()
            .collect();
        Ok(self
            .repo
            .list_items(None)?
            .into_iter()
            .filter(|item| !linked.contains(&item.id))
            .map(candidate_from)
            .collect())
    }

    /// 某个条目当前所属的分类（详情页的标签块）。
    pub fn item_categories(&self, item_id: &str) -> ApiResult<Vec<CategoryDto>> {
        let item = self.require_item(item_id)?;
        let key = category_item_key(&item.folder_path, item.file_filter.as_deref());
        let ids = self.repo.category_ids_for_item(&key)?;
        let mut categories = self.category_dtos()?;
        categories.retain(|category| ids.contains(&category.id));
        Ok(categories)
    }

    /// 条目自定义封面文件（本地视频；保存在数据根目录 item-covers 下）。
    fn item_cover_file(&self, item_id: &str) -> PathBuf {
        self.data_root
            .join("item-covers")
            .join(format!("{item_id}.img"))
    }

    /// 保存本地视频条目的自定义封面（前端 `<input type=file>` 读字节，data 为 base64）。
    ///
    /// 返回新的封面 data URL 供详情页立即刷新。
    pub fn set_item_cover_image(
        &self,
        item_id: &str,
        file_name: &str,
        data: &str,
    ) -> ApiResult<String> {
        let item = self.require_item(item_id)?;
        if item.kind != ItemKind::Video {
            return Err(AppError::Validation(
                "只有本地视频条目支持自定义封面".to_owned(),
            ));
        }
        let ext = Path::new(file_name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        const ALLOWED: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "gif"];
        if !ALLOWED.contains(&ext.as_str()) {
            return Err(AppError::Validation(
                "只支持 png / jpg / webp / bmp / gif".to_owned(),
            ));
        }
        let bytes = crate::cover::base64_decode(data)
            .ok_or_else(|| AppError::Validation("图片数据无法解析".to_owned()))?;
        if bytes.is_empty() || bytes.len() > 12 * 1024 * 1024 {
            return Err(AppError::Validation("图片为空或超过 12 MB".to_owned()));
        }
        let target = self.item_cover_file(&item.id);
        if let Some(dir) = target.parent() {
            std::fs::create_dir_all(dir).map_err(|err| {
                AppError::Core(CoreError::Io {
                    path: dir.to_path_buf(),
                    reason: err.to_string(),
                })
            })?;
        }
        std::fs::write(&target, &bytes).map_err(|err| {
            AppError::Core(CoreError::Io {
                path: target.clone(),
                reason: err.to_string(),
            })
        })?;
        tracing::info!(item = %item.id, bytes = bytes.len(), "已保存本地视频自定义封面");
        Ok(crate::cover::data_url(&bytes))
    }

    /// 分类封面副本目录：跟着数据根目录走（便携模式下在 `<exe>\data\category-covers`）。
    fn category_cover_dir(&self) -> PathBuf {
        self.data_root.join("category-covers")
    }

    /// 切换封面来源。`title` / `carousel` 不需要图片，直接清掉自定义副本。
    pub fn set_category_cover(&self, id: &str, kind: &str) -> ApiResult<Vec<CategoryDto>> {
        let kind = parse_cover_kind(kind);
        if kind == COVER_IMAGE {
            return Err(AppError::Validation(
                "自定义图片请走「本地图片」入口".to_owned(),
            ));
        }
        let previous = self.repo.category_by_id(id)?;
        self.repo.set_category_cover(id, kind, None)?;
        self.remove_cover_file(previous.and_then(|category| category.cover_path));
        self.category_dtos()
    }

    /// 保存用户选择的封面图（前端用 `<input type=file>` 读字节，走系统文件对话框）。
    ///
    /// 只接受 data 部分，不带 `data:image/png;base64,` 前缀；扩展名从文件名取。
    pub fn set_category_cover_image(
        &self,
        id: &str,
        file_name: &str,
        data: &str,
    ) -> ApiResult<Vec<CategoryDto>> {
        let ext = Path::new(file_name)
            .extension()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        const ALLOWED: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "gif"];
        if !ALLOWED.contains(&ext.as_str()) {
            return Err(AppError::Validation(
                "只支持 png / jpg / webp / bmp / gif".to_owned(),
            ));
        }
        let bytes = crate::cover::base64_decode(data)
            .ok_or_else(|| AppError::Validation("图片数据无法解析".to_owned()))?;
        if bytes.is_empty() || bytes.len() > 12 * 1024 * 1024 {
            return Err(AppError::Validation("图片为空或超过 12 MB".to_owned()));
        }

        let previous = self.repo.category_by_id(id)?;
        let dir = self.category_cover_dir();
        std::fs::create_dir_all(&dir).map_err(|err| {
            AppError::Core(CoreError::Io {
                path: dir.clone(),
                reason: err.to_string(),
            })
        })?;
        let target = dir.join(format!("{}.{ext}", uuid::Uuid::new_v4()));
        std::fs::write(&target, &bytes).map_err(|err| {
            AppError::Core(CoreError::Io {
                path: target.clone(),
                reason: err.to_string(),
            })
        })?;

        if let Err(err) =
            self.repo
                .set_category_cover(id, COVER_IMAGE, Some(&target.to_string_lossy()))
        {
            // 写库失败时不要留下孤儿文件。
            let _ = std::fs::remove_file(&target);
            return Err(err.into());
        }
        self.remove_cover_file(previous.and_then(|category| category.cover_path));
        self.category_dtos()
    }

    fn remove_cover_file(&self, path: Option<String>) {
        let Some(path) = path else { return };
        if let Err(err) = std::fs::remove_file(&path) {
            tracing::debug!(path = %path, error = %err, "删除旧封面副本失败");
        }
    }

    /// 自定义封面的 data URL（键为分类 id）。只有 image 类且文件存在时返回。
    pub fn category_cover_images(&self) -> ApiResult<HashMap<String, String>> {
        let mut out = HashMap::new();
        for category in self.repo.list_categories()? {
            if category.cover_kind != COVER_IMAGE {
                continue;
            }
            let Some(path) = category.cover_path else {
                continue;
            };
            match std::fs::read(&path) {
                Ok(bytes) if !bytes.is_empty() => {
                    out.insert(category.id, crate::cover::data_url(&bytes));
                }
                _ => {}
            }
        }
        Ok(out)
    }

    /// 轮播用：每个分类子树里的条目 id（直接条目优先，再递归子分类），最多 `limit` 个。
    ///
    /// 子分类卡本身不参与轮播，只贡献它下面的条目；隐藏成人内容时一并过滤。
    pub fn category_cover_preview(&self, limit: usize) -> ApiResult<HashMap<String, Vec<String>>> {
        let categories = self.repo.list_categories()?;
        let direct = self.repo.item_ids_by_category()?;
        let hide_nsfw = self
            .settings
            .load()
            .map(|value| value.hide_nsfw)
            .unwrap_or(true);
        let allowed: HashSet<String> = self
            .repo
            .list_items(None)?
            .into_iter()
            .filter(|item| !(hide_nsfw && item.nsfw == NsfwState::Adult))
            .map(|item| item.id)
            .collect();

        let mut children: HashMap<String, Vec<String>> = HashMap::new();
        for category in &categories {
            if let Some(parent) = &category.parent_id {
                children
                    .entry(parent.clone())
                    .or_default()
                    .push(category.id.clone());
            }
        }

        let limit = limit.clamp(1, 12);
        let mut out = HashMap::new();
        for category in &categories {
            let mut ids = Vec::new();
            collect_preview_ids(&category.id, &direct, &children, &allowed, limit, &mut ids);
            out.insert(category.id.clone(), ids);
        }
        Ok(out)
    }

    fn category_dtos(&self) -> ApiResult<Vec<CategoryDto>> {
        let categories = self.repo.list_categories()?;
        let counts = self.repo.counts_by_category()?;
        let index: HashMap<String, &Category> = categories
            .iter()
            .map(|category| (category.id.clone(), category))
            .collect();
        let mut out: Vec<CategoryDto> = categories
            .iter()
            .map(|category| CategoryDto {
                id: category.id.clone(),
                name: category.name.clone(),
                parent_id: category.parent_id.clone(),
                sort_order: category.sort_order,
                depth: category_depth(&index, category),
                item_count: counts.get(&category.id).copied().unwrap_or(0),
                cover_kind: parse_cover_kind(&category.cover_kind).to_owned(),
                has_cover: category.cover_kind == COVER_IMAGE
                    && category
                        .cover_path
                        .as_deref()
                        .is_some_and(|path| Path::new(path).is_file()),
            })
            .collect();
        out.sort_by(|left, right| {
            left.depth
                .cmp(&right.depth)
                .then_with(|| left.sort_order.cmp(&right.sort_order))
                .then_with(|| left.name.cmp(&right.name))
        });
        Ok(out)
    }

    fn keys_for_items(&self, item_ids: &[String]) -> ApiResult<Vec<String>> {
        let mut keys = Vec::new();
        for id in item_ids {
            if let Some(item) = self.repo.get_item(id)? {
                keys.push(category_item_key(
                    &item.folder_path,
                    item.file_filter.as_deref(),
                ));
            }
        }
        Ok(keys)
    }

    /// 清理指向已不存在条目的分类归属。扫描与删除后各调一次，失败只记日志。
    fn prune_category_links(&self) {
        match self.repo.prune_links() {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "清理失效的分类归属"),
            Err(err) => tracing::warn!(error = %err, "清理分类归属失败"),
        }
    }

    /// 清空条目记录（可按类型）：只删数据库，磁盘上的文件一概不碰。
    ///
    /// 进度、绑定、同步队列、冲突由外键级联清理；元数据缓存目录保留，
    /// 因为它是按 subject_id 存的，与条目记录无关。
    pub fn clear_items(&self, kind: Option<ItemKind>) -> ApiResult<usize> {
        // 运行中的播放会话会持续写进度并把条目当作外键引用，先拒绝清空，避免删到一半。
        let active = self.player.active()?;
        if !active.is_empty() {
            return Err(AppError::Validation(
                "有正在播放的条目，请先停止播放再清空记录".to_owned(),
            ));
        }
        let removed = self.repo.delete_all_items(kind)?;
        self.prune_category_links();
        tracing::info!(
            removed,
            kind = ?kind,
            "已清空条目记录（未触碰磁盘文件）"
        );
        Ok(removed)
    }

    /// 手动绑定 Bangumi 条目 ID。本阶段只落库并发占位事件，不调用任何 API（plan.md 6.2）。
    pub fn bind_bangumi_subject(
        &self,
        id: &str,
        subject_id: Option<i64>,
    ) -> ApiResult<ItemSummaryDto> {
        if let Some(value) = subject_id {
            if value <= 0 {
                return Err(AppError::Validation(
                    "Bangumi 条目 ID 必须是正整数".to_owned(),
                ));
            }
        }
        if self.require_item(id)?.kind == ItemKind::Video {
            return Err(AppError::Validation(
                "本地视频不支持绑定 Bangumi 条目".to_owned(),
            ));
        }
        let item = self.repo.bind_bangumi_subject(id, subject_id)?;
        self.bus.publish(AppEvent::LibraryItemBound {
            id: item.id.clone(),
            bangumi_subject_id: item.bangumi_subject_id,
        });
        tracing::info!(
            item = %item.id,
            subject = ?item.bangumi_subject_id,
            "手动绑定 Bangumi 条目（占位，未调用 API）"
        );
        Ok(self.to_summary(&item))
    }

    /// 游戏条目的绑定信息与运行状态。
    pub fn game_status(&self, id: &str) -> ApiResult<GameStatusDto> {
        let item = self.require_item(id)?;
        let running_pid = self.launcher.running_pid(&item.id)?;
        let binding = self
            .launcher
            .binding(&item)?
            .map(|config| binding_dto(&item, &config));
        Ok(GameStatusDto {
            running_pid,
            binding,
        })
    }

    /// 绑定或更换可执行文件，返回最新的绑定信息。
    pub fn set_game_binding(&self, id: &str, exe_path: &str) -> ApiResult<GameStatusDto> {
        let item = self.require_item(id)?;
        if item.kind != ItemKind::Game {
            return Err(AppError::Validation(
                "只有游戏条目可以绑定可执行文件".to_owned(),
            ));
        }
        self.launcher.set_binding(&item, exe_path)?;
        self.game_status(id)
    }

    pub fn start_game(&self, id: &str) -> ApiResult<RunningGame> {
        let item = self.require_item(id)?;
        Ok(self.launcher.start(&item)?)
    }

    pub fn running_games(&self) -> ApiResult<Vec<RunningGame>> {
        Ok(self.launcher.running()?)
    }

    pub fn active_sessions(&self) -> ApiResult<Vec<ActiveSession>> {
        Ok(self.player.active()?)
    }

    /// 播放条目内指定文件。集号取扫描解析结果，解析不到则用文件序号（从 1 起）。
    /// 播放「指定集之后」的第一集；已是最后一集时返回 None。
    ///
    /// 连播由前端全局订阅会话结束事件触发，因此这里只负责「下一集是谁」，
    /// 不依赖详情页是否还开着（离开页面也能继续）。
    pub fn play_next_episode(
        &self,
        item_id: &str,
        finished_episode: u32,
    ) -> ApiResult<Option<PlayingSession>> {
        let item = self.require_item(item_id)?;
        if !matches!(item.kind, ItemKind::Anime | ItemKind::Video) {
            return Ok(None);
        }
        let probe = self.probe_result(&item)?;
        // 自动连播只在同一内容类型内推进：正片播完不会自动跳进特典 / NCOP，
        // 特典播完也不会倒灌正片；不同内容的进度键天然独立，不会互相覆盖。
        let finished_special = probe
            .files
            .iter()
            .find(|file| file.episode == Some(finished_episode))
            .map(|file| file.special)
            .unwrap_or(false);
        let mut ordered: Vec<(u32, String)> = probe
            .files
            .iter()
            .filter(|file| file.special == finished_special)
            .filter_map(|file| file.episode.map(|episode| (episode, file.name.clone())))
            .collect();
        ordered.sort_by_key(|(episode, _)| *episode);
        let Some((_, file_name)) = ordered
            .into_iter()
            .find(|(episode, _)| *episode > finished_episode)
        else {
            return Ok(None);
        };
        self.play_episode(item_id, &file_name).map(Some)
    }

    /// 播放「指定集之前」的最后一集；已是第一集或找不到时返回 None。
    pub fn play_previous_episode(
        &self,
        item_id: &str,
        episode: u32,
    ) -> ApiResult<Option<PlayingSession>> {
        let item = self.require_item(item_id)?;
        if !matches!(item.kind, ItemKind::Anime | ItemKind::Video) {
            return Ok(None);
        }
        let probe = self.probe_result(&item)?;
        let current_special = probe
            .files
            .iter()
            .find(|file| file.episode == Some(episode))
            .map(|file| file.special)
            .unwrap_or(false);
        let previous = probe
            .files
            .iter()
            .filter(|file| file.special == current_special)
            .filter_map(|file| file.episode.map(|ep| (ep, file.name.clone())))
            .filter(|(ep, _)| *ep < episode)
            .max_by_key(|(ep, _)| *ep);
        let Some((_, file_name)) = previous else {
            return Ok(None);
        };
        self.play_episode(item_id, &file_name).map(Some)
    }

    /// 批量返回**已缓存**的封面（data URL），不发网络请求。
    ///
    /// 列表页切到封面视图时用：有缓存立刻显示，缺的由 `spawn_cover_prefetch` 后台补。
    pub fn item_covers_cached(&self, ids: &[String]) -> ApiResult<HashMap<String, String>> {
        let settings = self.settings.load()?;
        let cache = MetadataCache::new(settings.metadata_cache_dir);
        let mut covers = HashMap::new();
        for id in ids {
            let Ok(item) = self.require_item(id) else {
                continue;
            };
            // 本地视频自定义封面优先于 Bangumi 缓存
            let custom = self.item_cover_file(id);
            if custom.is_file() {
                if let Ok(bytes) = std::fs::read(&custom) {
                    if !bytes.is_empty() {
                        covers.insert(id.clone(), crate::cover::data_url(&bytes));
                        continue;
                    }
                }
            }
            let Some(subject_id) = item.bangumi_subject_id else {
                continue;
            };
            let path = cache.cover_file(subject_id);
            match std::fs::read(&path) {
                Ok(bytes) if !bytes.is_empty() => {
                    covers.insert(id.clone(), crate::cover::data_url(&bytes));
                }
                _ => {}
            }
        }
        Ok(covers)
    }

    /// 后台补齐缺失的封面，每完成一条发 `metadata:cover:ready`。
    ///
    /// 限并发 2：封面走 CDN，不值得占满带宽；失败只记日志，不打扰界面。
    pub fn spawn_cover_prefetch(self: &Arc<Self>, ids: Vec<String>) {
        let services = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let semaphore = Arc::new(tokio::sync::Semaphore::new(2));
            let mut tasks = tokio::task::JoinSet::new();
            for id in ids {
                let Ok(permit) = Arc::clone(&semaphore).acquire_owned().await else {
                    break;
                };
                let services = Arc::clone(&services);
                tasks.spawn(async move {
                    let _permit = permit;
                    // 已有缓存就不必再动网络。
                    if let Ok(item) = services.require_item(&id) {
                        if let Some(subject_id) = item.bangumi_subject_id {
                            let settings = match services.settings.load() {
                                Ok(settings) => settings,
                                Err(_) => return,
                            };
                            let cache = MetadataCache::new(settings.metadata_cache_dir);
                            if cache.cover_file(subject_id).is_file() {
                                return;
                            }
                            match cache
                                .ensure_cover(services.client.as_ref(), subject_id)
                                .await
                            {
                                Ok(Some(_)) => {
                                    services
                                        .bus
                                        .publish(AppEvent::MetadataCoverReady { item_id: id });
                                }
                                Ok(None) => {}
                                Err(err) => {
                                    tracing::debug!(error = %err, item = %id, "封面预热失败");
                                }
                            }
                        }
                    }
                });
            }
            while tasks.join_next().await.is_some() {}
        });
    }

    /// 读取（必要时下载并缓存）条目封面，返回 data URL。
    ///
    /// 未绑定 Bangumi、没有封面或下载失败都返回 None——封面是锦上添花，
    /// 不该让详情页报错或转圈。
    pub async fn item_cover(&self, item_id: &str) -> ApiResult<Option<String>> {
        let item = self.require_item(item_id)?;
        let custom = self.item_cover_file(item_id);
        if custom.is_file() {
            let bytes = std::fs::read(&custom)
                .map_err(|err| AppError::Internal(format!("读取自定义封面失败：{err}")))?;
            if !bytes.is_empty() {
                return Ok(Some(crate::cover::data_url(&bytes)));
            }
        }
        let Some(subject_id) = item.bangumi_subject_id else {
            return Ok(None);
        };
        let settings = self.settings.load()?;
        let cache = MetadataCache::new(settings.metadata_cache_dir);
        match cache.ensure_cover(self.client.as_ref(), subject_id).await {
            Ok(Some(path)) => {
                let bytes = std::fs::read(&path)
                    .map_err(|err| AppError::Internal(format!("读取封面失败：{err}")))?;
                Ok(Some(crate::cover::data_url(&bytes)))
            }
            Ok(None) => Ok(None),
            Err(err) => {
                tracing::warn!(error = %err, subject = subject_id, "封面缓存失败");
                Ok(None)
            }
        }
    }

    pub fn play_episode(&self, item_id: &str, file_name: &str) -> ApiResult<PlayingSession> {
        let item = self.require_item(item_id)?;
        if !matches!(item.kind, ItemKind::Anime | ItemKind::Video) {
            return Err(AppError::Validation(
                "只有动画或本地视频条目可以播放".to_owned(),
            ));
        }

        let folder = PathBuf::from(&item.folder_path);
        let probe = self.probe_result(&item)?;
        let index = probe
            .files
            .iter()
            .position(|file| file.name == file_name)
            .ok_or_else(|| AppError::Core(CoreError::ItemNotFound(file_name.to_owned())))?;
        let file = &probe.files[index];
        let episode = file.episode.unwrap_or((index as u32) + 1);
        let uri = folder.join(&file.name);
        if !uri.is_file() {
            return Err(AppError::Player(PlayerError::MediaNotFound(uri)));
        }

        // 先确认文件真实存在，再解析播放器：文件找不到时不该先报播放器的问题。
        // 播放方式由设置决定：内嵌 libmpv；外部模式下 player_path 为空则交给系统默认关联程序。
        let settings = self.settings.load()?;
        let player_settings = self.settings.load_player_settings()?;
        let choice = PlayerBackendChoice::from_settings(&settings);

        // 断点续播：取本集已有进度作为起点，进度写入时按「起点 + 本次时长」累加。
        // 已完成（播放到 EOF）的一集不续到结尾，直接从 0 重播；开始播放后的首次写库会清掉完成标记。
        let saved = self
            .progress
            .get(&item.id, episode, ProgressSource::Local)?;
        let completed = saved.as_ref().map(|row| row.completed).unwrap_or(false);
        let start_seconds = if !player_settings.resume_playback {
            0
        } else {
            saved
                .as_ref()
                .filter(|row| !row.completed)
                .map(|row| u64::try_from(row.watched_seconds).unwrap_or_default())
                .unwrap_or(0)
        };
        if completed {
            tracing::info!(item = %item.id, episode, "该集已看完，从头开始播放");
        }

        let using_embedded = choice == PlayerBackendChoice::Embedded;
        if !using_embedded {
            // 从内嵌播放切到外部播放：先停止并收尾内嵌会话，避免旧引擎在后台继续出声/推进进度。
            let embedded_active = self
                .player
                .active()?
                .iter()
                .any(|session| session.pid == EMBEDDED_PID);
            if embedded_active {
                if let Err(err) = self.embedded.stop_playback() {
                    tracing::debug!(error = %err, "切换外部播放器前停止内嵌播放失败");
                }
                if let Err(err) = self.player.check_once() {
                    tracing::warn!(error = %err, "切换外部播放器前收尾内嵌会话失败");
                }
            }
        }
        if using_embedded {
            let mut info = self
                .embedded_session
                .lock()
                .map_err(|_| AppError::Internal("内嵌播放会话状态不可用".to_owned()))?;
            *info = Some(EmbeddedSessionInfo {
                item_id: item.id.clone(),
                episode,
                file_name: file.name.clone(),
            });
        }
        self.ensure_player_backend(choice)?;
        match self
            .player
            .play(&item.id, episode, &file.name, &uri, start_seconds)
        {
            Ok(session) => {
                // 播放历史与进度键一致：同一个 (条目, 集号) 只保留一行，重复播放刷新而不是新增。
                self.record_history_started(
                    &item.id,
                    episode,
                    &file.name,
                    file.special,
                    file.special_index,
                );
                Ok(session)
            }
            Err(err) => {
                if using_embedded {
                    if let Ok(mut info) = self.embedded_session.lock() {
                        *info = None;
                    }
                }
                Err(AppError::Player(err))
            }
        }
    }

    /// 播放历史：记录一次播放开始（同一集重复播放只更新原记录，不产生重复历史）。
    fn record_history_started(
        &self,
        item_id: &str,
        episode: u32,
        file_name: &str,
        special: bool,
        special_index: Option<u32>,
    ) {
        if let Err(err) =
            self.history
                .record_started(item_id, episode, file_name, special, special_index)
        {
            tracing::warn!(error = %err, item = item_id, episode, "记录播放历史失败");
        }
    }

    /// 手动校正进度后同步历史：已有记录刷新时间；没有记录则按当前探测补齐文件信息。
    fn ensure_history_for_episode(&self, item: &LibraryItem, episode: u32) {
        match self.history.get(&item.id, episode) {
            Ok(Some(_)) => {
                if let Err(err) = self.history.touch(&item.id, episode) {
                    tracing::warn!(error = %err, item = %item.id, episode, "刷新播放历史失败");
                }
            }
            Ok(None) => match self.probe_result(item) {
                Ok(probe) => {
                    if let Some(file) = probe
                        .files
                        .iter()
                        .find(|file| file.episode == Some(episode))
                    {
                        self.record_history_started(
                            &item.id,
                            episode,
                            &file.name,
                            file.special,
                            file.special_index,
                        );
                    }
                }
                Err(err) => {
                    tracing::debug!(error = %err, item = %item.id, "校正进度时探测文件失败");
                }
            },
            Err(err) => {
                tracing::warn!(error = %err, item = %item.id, episode, "读取播放历史失败");
            }
        }
    }

    /// 最近播放历史：位置与完成状态从 progress 读取，历史表只负责「播过哪一集、哪个文件」。
    pub fn list_play_history(&self, limit: Option<u32>) -> ApiResult<Vec<PlayHistoryDto>> {
        let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
        let entries = self.history.list_recent(limit)?;
        let mut rows = Vec::with_capacity(entries.len());
        for entry in entries {
            let Ok(Some(item)) = self.repo.get_item(&entry.item_id) else {
                continue;
            };
            let episode = u32::try_from(entry.episode).unwrap_or_default();
            let progress = self
                .progress
                .get(&entry.item_id, episode, ProgressSource::Local)?;
            let watched_seconds = progress
                .as_ref()
                .map(|row| u64::try_from(row.watched_seconds).unwrap_or_default())
                .unwrap_or(0);
            let completed = progress.as_ref().map(|row| row.completed).unwrap_or(false);
            rows.push(PlayHistoryDto {
                item_id: entry.item_id,
                item_title: item.title,
                item_kind: item.kind,
                episode,
                file_name: entry.file_name,
                special: entry.special,
                special_index: entry.special_index,
                status: if completed { "watched" } else { "watching" }.to_owned(),
                watched_seconds,
                completed,
                started_at: entry.started_at,
                updated_at: entry.updated_at,
            });
        }
        Ok(rows)
    }

    pub fn list_progress(&self, item_id: &str) -> ApiResult<Vec<ProgressDto>> {
        let rows = self.progress.list_by_item(item_id)?;
        Ok(rows
            .into_iter()
            .map(|row| ProgressDto {
                episode: u32::try_from(row.episode).unwrap_or_default(),
                watched_seconds: u64::try_from(row.watched_seconds).unwrap_or_default(),
                source: row.source,
                updated_at: row.updated_at,
                completed: row.completed,
            })
            .collect())
    }

    /// 手动校正进度（plan.md 6.4 的「UI 提供手动校正入口」）。
    pub fn set_progress(
        &self,
        item_id: &str,
        episode: u32,
        watched_seconds: u64,
    ) -> ApiResult<ProgressDto> {
        if episode == 0 {
            return Err(AppError::Validation("集号必须大于 0".to_owned()));
        }
        let item = self.require_item(item_id)?;
        let row = self
            .progress
            .upsert(item_id, episode, watched_seconds, ProgressSource::Local)?;
        // 历史跟随手动校正：0 秒 = 未看，移除历史；>0 则刷新时间或补齐记录。
        if watched_seconds == 0 {
            if let Err(err) = self.history.remove(item_id, episode) {
                tracing::warn!(error = %err, item = %item_id, episode, "移除播放历史失败");
            }
        } else {
            self.ensure_history_for_episode(&item, episode);
        }
        // 播放中的会话要把起点一起校正，否则下一轮轮询会覆盖掉这次手动修改。
        self.player.rebase(item_id, episode, watched_seconds)?;
        // 内嵌播放中：同时把引擎跳到校正位置，否则真实播放位置会继续推进并覆盖校正值。
        let embedded_active = self
            .player
            .active()
            .map(|sessions| {
                sessions.iter().any(|session| {
                    session.pid == EMBEDDED_PID
                        && session.item_id == item_id
                        && session.episode == episode
                })
            })
            .unwrap_or(false);
        if embedded_active {
            let target = self
                .embedded
                .current_state()
                .and_then(|state| state.duration_seconds)
                .map(|duration| (watched_seconds as f64).min(duration))
                .unwrap_or(watched_seconds as f64);
            if let Err(err) = self.embedded.seek_to(target) {
                tracing::warn!(error = %err, item = item_id, episode, target, "校正进度时内嵌播放器跳转失败");
            }
        }
        // 手动校正是最明确的一次「我看到第几集」，直接进推送队列；
        // Bangumi 只有「看过 / 未看」，watched_seconds > 0 折算成看过。
        self.enqueue_progress(item_id, episode, watched_seconds)?;
        Ok(ProgressDto {
            episode,
            watched_seconds,
            source: row.source,
            updated_at: row.updated_at,
            completed: row.completed,
        })
    }

    /// 手动推进一次轮询。正常由后台任务驱动，测试与排障时可主动调用。
    pub fn tick(&self) -> ApiResult<()> {
        self.launcher.check_once()?;
        self.player.check_once()?;
        Ok(())
    }

    // ---- 统一播放器命令（阶段三：内嵌 libmpv 后端） ----

    /// 现有播放入口的统一别名：按设置选择内嵌/外部/系统默认播放器。
    pub fn player_open(&self, item_id: &str, file_name: &str) -> ApiResult<PlayingSession> {
        self.play_episode(item_id, file_name)
    }

    /// 播放下一集：未显式传 item/episode 时以当前会话为准。
    pub fn player_next(
        &self,
        item_id: Option<&str>,
        episode: Option<u32>,
    ) -> ApiResult<Option<PlayingSession>> {
        let (item_id, episode) = self.resolve_playback_target(item_id, episode)?;
        self.play_next_episode(&item_id, episode)
    }

    /// 播放上一集：未显式传 item/episode 时以当前会话为准。
    pub fn player_previous(
        &self,
        item_id: Option<&str>,
        episode: Option<u32>,
    ) -> ApiResult<Option<PlayingSession>> {
        let (item_id, episode) = self.resolve_playback_target(item_id, episode)?;
        self.play_previous_episode(&item_id, episode)
    }

    fn resolve_playback_target(
        &self,
        item_id: Option<&str>,
        episode: Option<u32>,
    ) -> ApiResult<(String, u32)> {
        match (item_id, episode) {
            (Some(item), Some(ep)) => Ok((item.to_owned(), ep)),
            (None, None) => {
                let sessions = self.player.active()?;
                if let Some(session) = sessions
                    .iter()
                    .find(|session| session.pid == EMBEDDED_PID)
                    .or_else(|| sessions.first())
                {
                    return Ok((session.item_id.clone(), session.episode));
                }
                Err(AppError::Player(PlayerError::MpvNotPlaying))
            }
            _ => Err(AppError::Validation(
                "itemId 与 episode 必须同时提供或同时省略".to_owned(),
            )),
        }
    }

    /// 内嵌控制命令的可用性守卫：外部模式下无内嵌会话时返回明确不支持错误。
    fn ensure_embedded_control(&self) -> ApiResult<()> {
        let settings = self.settings.load()?;
        if settings.playback_mode == PlaybackMode::Embedded {
            return Ok(());
        }
        let embedded_active = self
            .player
            .active()
            .map(|sessions| sessions.iter().any(|session| session.pid == EMBEDDED_PID))
            .unwrap_or(false);
        if embedded_active {
            return Ok(());
        }
        Err(AppError::Player(PlayerError::Unsupported(
            "当前使用外部播放器，内嵌播放控制不可用",
        )))
    }

    /// 内嵌引擎句柄（供宿主挂载 DirectComposition 渲染器；未初始化时为 None）。
    pub fn embedded_engine(&self) -> Option<Arc<player_adapter::MpvEngine>> {
        self.embedded.engine_handle()
    }

    /// 确保内嵌引擎已初始化并返回句柄（宿主在 UI 线程挂载 `MpvRenderer` 前调用）。
    ///
    /// 初始化失败（例如 libmpv-2.dll 缺失）不影响外部播放器模式；
    /// 宿主应记录告警并继续启动。
    pub fn ensure_embedded_engine(&self) -> ApiResult<Arc<player_adapter::MpvEngine>> {
        self.embedded
            .ensure_initialized()
            .map_err(AppError::Player)?;
        self.embedded
            .engine_handle()
            .ok_or_else(|| AppError::Internal("内嵌引擎初始化完成但未返回可用句柄".to_owned()))
    }

    /// 当前设置是否选择内嵌播放器（决定打开播放前是否需要恢复渲染宿主）。
    pub fn embedded_playback_selected(&self) -> bool {
        self.settings
            .load()
            .map(|settings| {
                PlayerBackendChoice::from_settings(&settings) == PlayerBackendChoice::Embedded
            })
            .unwrap_or(false)
    }

    /// 当前是否有活跃的内嵌播放会话（延迟释放前确认没有重新开始播放）。
    pub fn embedded_session_active(&self) -> bool {
        self.player
            .active()
            .map(|sessions| sessions.iter().any(|session| session.pid == EMBEDDED_PID))
            .unwrap_or(false)
    }

    /// 关闭播放器空闲后的资源释放：销毁预览/探测句柄与内嵌主引擎。
    ///
    /// 调用前必须已在 UI 线程 `render_host::detach()`（引擎仍挂载渲染器时会拒绝销毁）；
    /// 下次内嵌播放由宿主重新创建引擎并挂载渲染器。
    pub fn release_embedded_resources(&self) {
        if self.embedded_session_active() {
            tracing::info!("内嵌播放会话仍活跃，跳过空闲资源释放");
            return;
        }
        if let Ok(mut guard) = self.thumbnailer.lock() {
            let _ = guard.take();
        }
        if let Ok(mut guard) = self.inspector.lock() {
            let _ = guard.take();
        }
        if let Ok(mut session) = self.embedded_session.lock() {
            *session = None;
        }
        if self.embedded.is_initialized() {
            self.embedded.shutdown();
            tracing::info!("播放器空闲资源已释放（内嵌引擎与预览/探测句柄）");
        }
    }

    pub fn player_play(&self) -> ApiResult<PlayerStateDto> {
        self.ensure_embedded_control()?;
        self.embedded.play_resume().map_err(AppError::Player)?;
        self.player_state_dto()
    }

    pub fn player_pause(&self) -> ApiResult<PlayerStateDto> {
        self.ensure_embedded_control()?;
        self.embedded.pause_playback().map_err(AppError::Player)?;
        self.player_state_dto()
    }

    pub fn player_stop(&self) -> ApiResult<PlayerStateDto> {
        self.ensure_embedded_control()?;
        self.embedded.stop_playback().map_err(AppError::Player)?;
        // 立即按现有 Player 规则写最终进度并广播结束事件；引擎随后还会发 Stop 事件，
        // check_once 已无会话可收尾，因此不会重复发 finished。
        if let Err(err) = self.player.check_once() {
            tracing::warn!(error = %err, "停止内嵌播放后收尾会话失败");
        }
        let state = self.player_state_dto()?;
        self.publish_player_state_event(&state);
        Ok(state)
    }

    pub fn player_scrub(&self, seconds: f64) -> ApiResult<()> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "跳转位置必须是非负有限秒数".to_owned(),
            )));
        }
        self.ensure_embedded_control()?;
        self.embedded.seek_to(seconds).map_err(AppError::Player)?;
        Ok(())
    }

    pub fn player_seek(&self, seconds: f64) -> ApiResult<PlayerStateDto> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "跳转位置必须是非负有限秒数".to_owned(),
            )));
        }
        self.ensure_embedded_control()?;
        self.embedded.seek_to(seconds).map_err(AppError::Player)?;
        // seek 后进度同步：立即把本地进度写到目标位置并重置会话基线，
        // 引擎异步完成跳转前的旧位置不会在下一轮轮询里把进度写回旧值。
        if let Some(session) = self
            .player
            .active()?
            .into_iter()
            .find(|session| session.pid == EMBEDDED_PID)
        {
            let target = seconds.max(0.0) as u64;
            if let Err(err) = self.progress.upsert(
                &session.item_id,
                session.episode,
                target,
                ProgressSource::Local,
            ) {
                tracing::warn!(
                    error = %err,
                    item = %session.item_id,
                    episode = session.episode,
                    "记录 seek 后进度失败"
                );
            } else if let Err(err) = self
                .player
                .rebase(&session.item_id, session.episode, target)
            {
                tracing::warn!(error = %err, "seek 后重置播放会话基线失败");
            }
        }
        self.player_state_dto()
    }

    pub fn player_set_volume(&self, volume: f64) -> ApiResult<PlayerStateDto> {
        if !volume.is_finite() || !(0.0..=100.0).contains(&volume) {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "音量必须在 0 到 100 之间".to_owned(),
            )));
        }
        self.ensure_embedded_control()?;
        self.embedded.set_volume(volume).map_err(AppError::Player)?;
        let state = self.player_state_dto()?;
        self.publish_player_state_event(&state);
        Ok(state)
    }

    pub fn player_set_mute(&self, muted: bool) -> ApiResult<PlayerStateDto> {
        self.ensure_embedded_control()?;
        self.embedded.set_mute(muted).map_err(AppError::Player)?;
        let state = self.player_state_dto()?;
        self.publish_player_state_event(&state);
        Ok(state)
    }

    pub fn player_set_speed(&self, speed: f64) -> ApiResult<PlayerStateDto> {
        if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "倍速必须在 0.25 到 4.0 之间".to_owned(),
            )));
        }
        self.ensure_embedded_control()?;
        self.embedded.set_speed(speed).map_err(AppError::Player)?;
        let state = self.player_state_dto()?;
        self.publish_player_state_event(&state);
        Ok(state)
    }

    pub fn player_get_state(&self) -> ApiResult<PlayerStateDto> {
        self.player_state_dto()
    }

    pub fn player_get_tracks(&self) -> ApiResult<Vec<PlayerTrackDto>> {
        let Some(state) = self.embedded.current_state() else {
            return Ok(Vec::new());
        };
        Ok(state.tracks.iter().map(track_dto).collect())
    }

    /// 选择轨道：`kind` 为 `audio` / `subtitle` / `video`；`track_id=None` 表示音频自动、字幕关闭。
    pub fn player_select_track(
        &self,
        kind: &str,
        track_id: Option<i64>,
    ) -> ApiResult<PlayerStateDto> {
        let kind = parse_track_kind(kind)?;
        if kind == TrackKind::Video && track_id.is_none() {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "视频轨道必须提供 trackId".to_owned(),
            )));
        }
        self.ensure_embedded_control()?;
        self.embedded
            .select_track_kind(kind, track_id)
            .map_err(AppError::Player)?;
        self.wait_track_selection(kind, track_id);
        self.player_state_dto()
    }

    pub fn player_add_subtitle(&self, path: &str) -> ApiResult<PlayerStateDto> {
        if path.trim().is_empty() {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "字幕路径不能为空".to_owned(),
            )));
        }
        self.ensure_embedded_control()?;
        let before = self.embedded.current_state().map(|state| {
            (
                state
                    .tracks
                    .iter()
                    .filter(|track| track.kind == TrackKind::Subtitle)
                    .count(),
                state.subtitle_track_id,
            )
        });
        self.embedded
            .add_subtitle_file(Path::new(path))
            .map_err(AppError::Player)?;
        if let Some((before_count, before_selected)) = before {
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(800);
            loop {
                let loaded = self
                    .embedded
                    .current_state()
                    .map(|state| {
                        state
                            .tracks
                            .iter()
                            .filter(|track| track.kind == TrackKind::Subtitle)
                            .count()
                            > before_count
                            || state.subtitle_track_id != before_selected
                    })
                    .unwrap_or(true);
                if loaded || std::time::Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }
        self.player_state_dto()
    }

    pub fn player_fullscreen(&self, enabled: bool) -> ApiResult<PlayerStateDto> {
        self.ensure_embedded_control()?;
        self.embedded
            .ensure_initialized()
            .map_err(AppError::Player)?;
        self.embedded
            .set_fullscreen_flag(enabled)
            .map_err(AppError::Player)?;
        let state = self.player_state_dto()?;
        self.publish_player_state_event(&state);
        Ok(state)
    }

    /// 读取独立播放器设置中心配置。
    pub fn get_player_settings(&self) -> ApiResult<PlayerSettings> {
        self.settings.load_player_settings()
    }

    /// 保存播放器设置：校验 → 校验高级参数 → 持久化 → 即时应用。
    ///
    /// 返回规范化后的设置与需要重新初始化才能完全生效的提示；
    /// 音频输出等启动期参数已写入持久化配置，引擎下次创建时生效。
    pub fn save_player_settings(&self, input: PlayerSettings) -> ApiResult<PlayerSettingsUpdate> {
        let previous = self.settings.load_player_settings()?;
        let next = normalize_player_settings(input)?;
        let extra_options = parse_extra_args(&next.extra_args).map_err(AppError::Validation)?;
        if let Some(engine) = self.embedded.engine_handle() {
            engine
                .validate_options(&extra_options)
                .map_err(AppError::Player)?;
        }
        self.settings.store_player_settings(&next)?;
        self.embedded.configure(mpv_config(&next));
        let hints = self.apply_player_settings_runtime(&previous, &next, &extra_options);
        Ok(PlayerSettingsUpdate {
            settings: next,
            hints,
        })
    }

    /// 恢复播放器设置默认值，并即时应用可运行时调整的参数。
    pub fn reset_player_settings(&self) -> ApiResult<PlayerSettingsUpdate> {
        let previous = self.settings.load_player_settings()?;
        let next = PlayerSettings::default();
        self.settings.clear_player_settings()?;
        self.embedded.configure(mpv_config(&next));
        let hints = self.apply_player_settings_runtime(&previous, &next, &[]);
        Ok(PlayerSettingsUpdate {
            settings: next,
            hints,
        })
    }

    /// 把变更的播放器设置即时应用到已初始化的内嵌引擎；启动期参数只累计提示。
    fn apply_player_settings_runtime(
        &self,
        previous: &PlayerSettings,
        next: &PlayerSettings,
        extra_options: &[(String, String)],
    ) -> Vec<String> {
        let mut hints = Vec::new();
        let Some(engine) = self.embedded.engine_handle() else {
            return hints;
        };

        let previous_options: std::collections::HashMap<String, String> =
            base_mpv_options(previous).into_iter().collect();
        for (name, value) in base_mpv_options(next) {
            if previous_options.get(&name) == Some(&value) {
                continue;
            }
            let applied = if name == "volume" {
                engine.set_volume(f64::from(next.default_volume))
            } else {
                engine.set_property_string(&name, &value)
            };
            if let Err(err) = applied {
                tracing::warn!(option = %name, error = %err, "运行时应用播放器参数失败");
                hints.push(format!("设置「{name}」已保存，将在下次启动播放器时生效"));
            }
        }

        if previous.hwdec != next.hwdec {
            if let Err(err) = engine.set_property_string("hwdec", &next.hwdec) {
                tracing::warn!(error = %err, "运行时应用硬件解码设置失败");
            }
            hints.push("硬件解码模式已切换，重新打开视频后生效".to_owned());
        }

        if previous.audio_output != next.audio_output {
            let label = if next.audio_output == "wasapi" {
                "WASAPI"
            } else {
                "自动"
            };
            hints.push(format!("音频输出已切换为「{label}」，重启应用后生效"));
        }
        if previous.audio_language != next.audio_language {
            hints.push("默认音轨偏好将在下次打开视频时生效".to_owned());
        }
        if (previous.default_speed - next.default_speed).abs() > f64::EPSILON {
            if let Err(err) = engine.set_default_speed(next.default_speed) {
                tracing::warn!(error = %err, "更新引擎默认倍速失败");
            }
            if let Err(err) = engine.set_speed(next.default_speed) {
                tracing::warn!(error = %err, "运行时应用默认倍速失败");
            }
        }

        let (changed_extra, removed_extra) = diff_extra_args(previous, next);
        for (name, value) in extra_options {
            if !changed_extra
                .iter()
                .any(|(changed_name, changed_value)| changed_name == name && changed_value == value)
            {
                continue;
            }
            if let Err(err) = engine.set_property_string(name, value) {
                tracing::warn!(option = %name, error = %err, "运行时应用高级参数失败");
                hints.push(format!(
                    "高级参数「{name}」已保存，将在下次启动播放器时生效"
                ));
            }
        }
        if !removed_extra.is_empty() {
            hints.push(format!(
                "已移除的高级参数（{}）将在下次启动播放器后失效",
                removed_extra.join("、")
            ));
        }

        self.publish_current_player_state();
        hints
    }

    /// 读取当前内嵌引擎的性能监控快照；引擎未初始化时返回空字段。
    pub fn player_get_stats(&self) -> ApiResult<PlayerStatsDto> {
        let Some(engine) = self.embedded.engine_handle() else {
            return Ok(PlayerStatsDto::default());
        };
        engine
            .stats()
            .map(PlayerStatsDto::from)
            .map_err(AppError::Player)
    }

    /// 读取当前文件的章节列表；无章节/未播放时返回空列表。
    pub fn player_get_chapters(&self) -> ApiResult<Vec<PlayerChapterDto>> {
        let Some(engine) = self.embedded.engine_handle() else {
            return Ok(Vec::new());
        };
        let chapters = engine.chapters().map_err(AppError::Player)?;
        Ok(chapters
            .into_iter()
            .map(|chapter| PlayerChapterDto {
                title: chapter.title,
                time_seconds: chapter.time_seconds,
            })
            .collect())
    }

    /// 截取当前播放文件在 `time_seconds` 处的画面，返回 JPEG data URL（进度条拖动小窗用）。
    ///
    /// `exact=true` 精确解码到目标时间点；`false` 只跳到目标前的最近关键帧（快速预览用）。
    pub fn player_preview_frame(&self, time_seconds: f64, exact: bool) -> ApiResult<String> {
        if !time_seconds.is_finite() || time_seconds < 0.0 {
            return Err(AppError::Player(PlayerError::MpvInvalidArgument(
                "预览帧时间必须是非负有限秒数".to_owned(),
            )));
        }
        let session = self
            .embedded_session
            .lock()
            .map_err(|_| AppError::Internal("内嵌播放会话状态不可用".to_owned()))?
            .clone()
            .ok_or(AppError::Player(PlayerError::MpvNotPlaying))?;
        let item = self.require_item(&session.item_id)?;
        let media = PathBuf::from(&item.folder_path).join(&session.file_name);
        if !media.is_file() {
            return Err(AppError::Player(PlayerError::MediaNotFound(media)));
        }

        let mut guard = self
            .thumbnailer
            .lock()
            .map_err(|_| AppError::Internal("预览帧状态不可用".to_owned()))?;
        if guard.is_none() {
            let engine = self
                .embedded
                .engine_handle()
                .ok_or(AppError::Player(PlayerError::MpvNotPlaying))?;
            let created =
                player_adapter::MpvThumbnailer::new(engine.dll_path()).map_err(AppError::Player)?;
            *guard = Some(created);
        }
        let bytes = guard
            .as_ref()
            .ok_or_else(|| AppError::Internal("预览帧引擎不可用".to_owned()))?
            .snapshot(&media, time_seconds, exact)
            .map_err(AppError::Player)?;
        use base64::Engine as _;
        Ok(format!(
            "data:image/jpeg;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    }

    fn wait_track_selection(&self, kind: TrackKind, track_id: Option<i64>) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(800);
        loop {
            let Some(state) = self.embedded.current_state() else {
                return;
            };
            let matched = match (kind, track_id) {
                (TrackKind::Audio, Some(id)) => state.audio_track_id == Some(id),
                (TrackKind::Subtitle, Some(id)) => state.subtitle_track_id == Some(id),
                (TrackKind::Video, Some(id)) => state.video_track_id == Some(id),
                (TrackKind::Subtitle, None) => state.subtitle_track_id.is_none(),
                (TrackKind::Video, None) => state.video_track_id.is_none(),
                (TrackKind::Audio, None) => state
                    .tracks
                    .iter()
                    .any(|track| track.kind == TrackKind::Audio && track.selected),
                (TrackKind::Unknown, _) => true,
            };
            if matched || std::time::Instant::now() >= deadline {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    fn embedded_session_ids(&self) -> (Option<String>, Option<u32>) {
        self.embedded_session
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .map(|info| (Some(info.item_id), Some(info.episode)))
            .unwrap_or((None, None))
    }

    fn player_state_dto(&self) -> ApiResult<PlayerStateDto> {
        let settings = self.settings.load()?;
        let mode = settings.playback_mode;
        let embedded_state = self.embedded.current_state();
        let session = self
            .embedded_session
            .lock()
            .map_err(|_| AppError::Internal("内嵌播放会话状态不可用".to_owned()))?
            .clone();
        let embedded_active = embedded_state
            .as_ref()
            .map(|state| is_active_status(state.status))
            .unwrap_or(false);
        if mode == PlaybackMode::Embedded || embedded_active {
            return Ok(player_state_from_engine(
                mode.as_str(),
                embedded_state.as_ref(),
                session.as_ref(),
            ));
        }
        let active = self.player.active()?;
        if let Some(session) = active
            .iter()
            .find(|session| session.pid != EMBEDDED_PID)
            .or_else(|| active.first())
        {
            return Ok(PlayerStateDto {
                mode: mode.as_str().to_owned(),
                active: true,
                status: "playing".to_owned(),
                item_id: Some(session.item_id.clone()),
                episode: Some(session.episode),
                file_name: Some(session.file_name.clone()),
                position_seconds: Some(session.position_seconds as f64),
                duration_seconds: None,
                paused: false,
                volume: 100.0,
                muted: false,
                speed: 1.0,
                fullscreen: false,
                audio_track_id: None,
                subtitle_track_id: None,
                video_track_id: None,
                hwdec: None,
                error: None,
                tracks: Vec::new(),
            });
        }
        Ok(player_state_from_engine(mode.as_str(), None, None))
    }

    fn publish_player_state_event(&self, state: &PlayerStateDto) {
        self.bus.publish(AppEvent::PlayerStateChanged {
            item_id: state.item_id.clone(),
            episode: state.episode,
            file_name: state.file_name.clone(),
            status: state.status.clone(),
            paused: state.paused,
            volume: state.volume,
            muted: state.muted,
            speed: state.speed,
            fullscreen: state.fullscreen,
            audio_track_id: state.audio_track_id,
            subtitle_track_id: state.subtitle_track_id,
            video_track_id: state.video_track_id,
            position_seconds: state.position_seconds,
            duration_seconds: state.duration_seconds,
        });
    }

    fn publish_current_player_state(&self) {
        if let Ok(state) = self.player_state_dto() {
            self.publish_player_state_event(&state);
        }
    }

    /// 内嵌引擎事件 → 统一播放器事件 / 立即收尾会话（写最终进度并广播结束）。
    ///
    /// 同步纯函数式处理，由独立后台任务串行消费事件流；重复的 PlaybackEnded 只会收尾一次
    /// （`Player::check_once` 会移除会话，二次调用为空操作）。
    pub(crate) fn process_embedded_event(&self, event: MpvEvent) {
        match event {
            MpvEvent::FileLoading { .. } => {
                self.publish_current_player_state();
            }
            MpvEvent::FileLoaded { path, .. } => {
                self.publish_current_player_state();
                let (item_id, episode) = self.embedded_session_ids();
                let state = self.embedded.current_state();
                let (video_track_id, codec) =
                    state.as_ref().map(video_track_info).unwrap_or((None, None));
                self.bus.publish(AppEvent::PlayerVideoChanged {
                    item_id: item_id.clone(),
                    episode,
                    video_track_id,
                    codec,
                });
                let file_name = self
                    .embedded_session
                    .lock()
                    .ok()
                    .and_then(|guard| guard.as_ref().map(|info| info.file_name.clone()))
                    .or_else(|| {
                        Path::new(&path)
                            .file_name()
                            .map(|name| name.to_string_lossy().into_owned())
                    });
                self.bus.publish(AppEvent::PlayerRenderReady {
                    item_id,
                    episode,
                    file_name,
                });
            }
            MpvEvent::TimeChanged {
                position_seconds,
                duration_seconds,
            } => {
                let (item_id, episode) = self.embedded_session_ids();
                self.bus.publish(AppEvent::PlayerTimeUpdated {
                    item_id,
                    episode,
                    position_seconds,
                    duration_seconds,
                });
            }
            MpvEvent::PausedChanged { .. } => {
                self.publish_current_player_state();
            }
            MpvEvent::TracksChanged {
                tracks,
                audio_track_id,
                subtitle_track_id,
                video_track_id,
            } => {
                self.publish_current_player_state();
                let (item_id, episode) = self.embedded_session_ids();
                let payloads: Vec<PlayerTrackPayload> = tracks.iter().map(track_payload).collect();
                self.bus.publish(AppEvent::PlayerTrackChanged {
                    item_id: item_id.clone(),
                    episode,
                    audio_track_id,
                    subtitle_track_id,
                    video_track_id,
                    tracks: payloads,
                });
                let selected_video = tracks
                    .iter()
                    .find(|track| track.kind == TrackKind::Video && track.selected)
                    .or_else(|| tracks.iter().find(|track| track.kind == TrackKind::Video));
                self.bus.publish(AppEvent::PlayerVideoChanged {
                    item_id,
                    episode,
                    video_track_id: video_track_id.or_else(|| selected_video.map(|t| t.id)),
                    codec: selected_video.and_then(|track| track.codec.clone()),
                });
            }
            MpvEvent::PlaybackEnded { .. } => {
                // 先让现有 Player 会话机制收尾（写最终进度 + 发 legacy/unified finished），
                // 再广播结束后的状态；重复事件不会重复发 finished。
                if let Err(err) = self.player.check_once() {
                    tracing::warn!(error = %err, "内嵌播放结束收尾失败");
                }
                self.publish_current_player_state();
            }
            MpvEvent::Error { message, path } => {
                let (item_id, episode) = self.embedded_session_ids();
                self.bus.publish(AppEvent::PlayerErrorOccurred {
                    item_id,
                    episode,
                    message,
                    path,
                });
            }
        }
    }

    async fn run_player_events(self: Arc<Self>) {
        let mut receiver = self.embedded.subscribe_events();
        loop {
            match receiver.recv().await {
                Ok(event) => self.process_embedded_event(event),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    tracing::warn!(skipped, "内嵌播放器事件订阅落后，已跳过部分事件");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    }

    // ---- M3 同步（离线骨架） ----

    /// 设置收藏状态 / 评分：落库并（已绑定时）入同步队列。
    pub fn set_collection(
        &self,
        id: &str,
        collection_status: Option<i64>,
        rating: Option<i64>,
    ) -> ApiResult<CollectionDto> {
        if let Some(status) = collection_status {
            if !(1..=5).contains(&status) {
                return Err(AppError::Validation(
                    "收藏状态必须是 1-5（想看/看过/在看/搁置/抛弃）".to_owned(),
                ));
            }
        }
        if let Some(value) = rating {
            if !(0..=10).contains(&value) {
                return Err(AppError::Validation("评分必须在 0-10 之间".to_owned()));
            }
        }
        let item = self.repo.set_collection(id, collection_status, rating)?;
        if let Some(subject_id) = item.bangumi_subject_id {
            let payload = CollectionPayload {
                item_id: item.id.clone(),
                subject_id,
                collection_status: item.collection_status,
                rating: item.rating,
            };
            let entry = self.sync_queue.enqueue(
                Some(&item.id),
                library_core::model::sync_op::COLLECTION,
                &payload.to_json()?,
            )?;
            self.bus.publish(AppEvent::SyncQueueEnqueued {
                id: entry.id,
                item_id: entry.item_id,
                op: entry.op,
            });
        }
        Ok(CollectionDto {
            item_id: item.id,
            collection_status: item.collection_status,
            rating: item.rating,
            collection_updated_at: item.collection_updated_at,
        })
    }

    /// 该集号对应的是否是附属内容（SPs / 特典 / NCOP 等）。
    ///
    /// 附属内容的集号是本地顺延出来的，Bangumi 上没有对应剧集；推上去只会换来一条
    /// 永远「找不到第 N 集」的失败记录，还会在同步页常驻。
    /// 探测失败时按正片处理：目录暂时读不到，不该成为丢掉真实进度的理由。
    fn is_special_episode(&self, item: &LibraryItem, episode: u32) -> bool {
        match self.probe_result(item) {
            Ok(probe) => probe
                .files
                .iter()
                .any(|file| file.episode == Some(episode) && file.special),
            Err(err) => {
                tracing::warn!(item = %item.id, error = %err, "探测附属内容失败，按正片处理");
                false
            }
        }
    }

    /// 若条目已绑定 Bangumi，则把单集进度写入推送队列。未绑定直接跳过。
    fn enqueue_progress(&self, item_id: &str, episode: u32, watched_seconds: u64) -> ApiResult<()> {
        let Some(item) = self.repo.get_item(item_id)? else {
            return Ok(());
        };
        let Some(subject_id) = item.bangumi_subject_id else {
            return Ok(());
        };
        // 放在绑定判断之后：未绑定条目本来就不同步，没必要为它去探测目录。
        if item.kind == ItemKind::Anime && self.is_special_episode(&item, episode) {
            tracing::debug!(item = %item.id, episode, "附属内容不参与云端同步");
            return Ok(());
        }
        // 去重：同一集最近的队列项（含已推送完成）与本次「看过 / 未看」语义相同就不重复入队。
        // Bangumi 单集只有布尔看过状态，重复完成记录没有必要多次推送。
        let entries = self.sync_queue.list_all()?;
        let latest_watched = entries.iter().rev().find_map(|entry| {
            if entry.item_id.as_deref() != Some(item.id.as_str())
                || entry.op != library_core::model::sync_op::PROGRESS
            {
                return None;
            }
            ProgressPayload::from_json(&entry.payload_json)
                .ok()
                .filter(|payload| payload.episode == episode)
                .map(|payload| payload.watched_seconds > 0)
        });
        if latest_watched == Some(watched_seconds > 0) {
            tracing::debug!(
                item = %item.id,
                episode,
                watched = watched_seconds > 0,
                "相同看过状态的进度已在队列中或已推送，跳过重复入队"
            );
            return Ok(());
        }
        let payload = ProgressPayload {
            item_id: item.id.clone(),
            subject_id,
            episode,
            watched_seconds,
        };
        let entry = self.sync_queue.enqueue(
            Some(&item.id),
            library_core::model::sync_op::PROGRESS,
            &payload.to_json()?,
        )?;
        self.bus.publish(AppEvent::SyncQueueEnqueued {
            id: entry.id,
            item_id: entry.item_id,
            op: entry.op,
        });
        Ok(())
    }

    pub fn list_sync_queue(&self) -> ApiResult<Vec<SyncQueueDto>> {
        let entries = self.sync_queue.list_all()?;
        Ok(entries
            .into_iter()
            .map(|entry| SyncQueueDto {
                item_title: entry
                    .item_id
                    .as_deref()
                    .and_then(|id| self.repo.get_item(id).ok().flatten())
                    .map(|item| item.title),
                id: entry.id,
                item_id: entry.item_id,
                op: entry.op,
                status: entry.status.as_str().to_owned(),
                attempts: entry.attempts,
                next_retry_at: entry.next_retry_at,
                created_at: entry.created_at,
            })
            .collect())
    }

    pub fn sync_stats(&self) -> ApiResult<SyncStatsDto> {
        let stats = self.sync_engine.stats()?;
        Ok(SyncStatsDto {
            authorized: self.client.is_authorized(),
            pending: stats.pending,
            failed: stats.failed,
            done: stats.done,
            unresolved_conflicts: stats.unresolved_conflicts,
        })
    }

    /// 手动触发一次推送（按限速逐条发送）。
    pub async fn push_pending(&self, limit: usize) -> ApiResult<PushReportDto> {
        let report = self.sync_engine.push_pending(limit.max(1)).await?;
        Ok(PushReportDto {
            attempted: report.attempted,
            succeeded: report.succeeded,
            failed: report.failed,
        })
    }

    /// 拉取所有已绑定条目的云端数据并与本地比较（plan.md 6.6 启动拉取）。
    pub async fn pull_all(&self) -> ApiResult<PullReportDto> {
        if !self.client.is_authorized() {
            return Err(AppError::Sync(bangumi_sync::SyncError::NotAuthorized));
        }
        let started = std::time::Instant::now();
        let items = self.repo.list_items(None)?;
        let mut report = PullReportDto {
            scanned_items: 0,
            conflicts: 0,
            imported_collection: 0,
            imported_progress: 0,
            messages: Vec::new(),
        };

        let mut consecutive_network_failures = 0usize;
        // 旧规则把「云端没标过」当成分歧，给未推送的本地进度记了冲突；
        // 新规则不再产生这类记录，这里顺手清掉历史遗留，免得用户还要手工裁决一遍。
        match self.conflicts.discard_stale_progress_conflicts() {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "清理旧的单集进度冲突"),
            Err(err) => tracing::warn!(error = %err, "清理旧进度冲突失败"),
        }
        for item in items {
            let Some(subject_id) = item.bangumi_subject_id else {
                continue;
            };
            let local = LocalCollection {
                item_id: item.id.clone(),
                subject_id,
                collection_status: item.collection_status,
                rating: item.rating,
                collection_updated_at: item.collection_updated_at.clone(),
            };
            let local_progress = self.local_progress(&item, subject_id)?;
            match self.sync_engine.pull_item(&local, &local_progress).await {
                Ok(pull) => {
                    report.scanned_items += 1;
                    report.conflicts += pull.conflicts.len();
                    if pull.imported_collection {
                        report.imported_collection += 1;
                    }
                    report.imported_progress += pull.imported_progress;
                    for conflict in &pull.conflicts {
                        self.bus.publish(AppEvent::SyncConflictDetected {
                            item_id: item.id.clone(),
                            field: conflict.field.clone(),
                        });
                    }
                }
                Err(err) => {
                    let text = err.to_string();
                    let network = text.contains("网络请求失败") || text.contains("超时");
                    report.messages.push(format!(
                        "{} 拉取失败：{}",
                        item.title,
                        short_reason(&text, 80)
                    ));
                    if network {
                        consecutive_network_failures += 1;
                        // 网络整体不可用时，后面每个条目都要等一次超时，没必要。
                        if consecutive_network_failures >= 2 {
                            report.messages.push(
                                "网络不可用，已跳过剩余条目的云端拉取；请检查代理或稍后重试"
                                    .to_owned(),
                            );
                            break;
                        }
                    } else {
                        consecutive_network_failures = 0;
                    }
                }
            }
        }
        tracing::info!(
            elapsed_ms = started.elapsed().as_millis(),
            items = report.scanned_items,
            "拉取云端完成"
        );
        Ok(report)
    }

    fn local_progress(&self, item: &LibraryItem, subject_id: i64) -> ApiResult<Vec<LocalProgress>> {
        let rows = self.progress.list_by_item(&item.id)?;
        Ok(rows
            .into_iter()
            .filter(|row| row.source == ProgressSource::Local.as_str())
            .map(|row| LocalProgress {
                item_id: item.id.clone(),
                subject_id,
                episode: u32::try_from(row.episode).unwrap_or_default(),
                watched_seconds: u64::try_from(row.watched_seconds).unwrap_or_default(),
                updated_at: Some(row.updated_at),
            })
            .collect())
    }

    pub fn list_conflicts(&self) -> ApiResult<Vec<ConflictDto>> {
        let rows = self.conflicts.list_unresolved()?;
        Ok(rows
            .into_iter()
            .map(|row| ConflictDto {
                item_title: row
                    .item_id
                    .as_deref()
                    .and_then(|id| self.repo.get_item(id).ok().flatten())
                    .map(|item| item.title),
                id: row.id,
                item_id: row.item_id,
                field: row.field,
                local_value: row.local_value,
                cloud_value: row.cloud_value,
                local_ts: row.local_ts,
                cloud_ts: row.cloud_ts,
            })
            .collect())
    }

    /// 批量裁决冲突：`choice` 为 `local` 采用本地，`cloud` 采用云端。
    pub fn resolve_conflicts(&self, ids: &[String], choice: &str) -> ApiResult<ResolveReportDto> {
        let choice = choice.to_ascii_lowercase();
        if choice != "local" && choice != "cloud" {
            return Err(AppError::Validation(
                "裁决方式只能是 local 或 cloud".to_owned(),
            ));
        }
        let unresolved = self.conflicts.list_unresolved()?;
        let mut resolved = 0;
        for conflict in unresolved
            .into_iter()
            .filter(|row| ids.is_empty() || ids.contains(&row.id))
        {
            if let Some(item_id) = conflict.item_id.clone() {
                if let Err(err) = self.apply_conflict(&item_id, &conflict, &choice) {
                    tracing::warn!(conflict = %conflict.id, error = %err, "应用冲突失败，跳过");
                    continue;
                }
            }
            self.conflicts.resolve(&conflict.id)?;
            resolved += 1;
        }
        Ok(ResolveReportDto { resolved })
    }

    fn apply_conflict(
        &self,
        item_id: &str,
        conflict: &library_core::model::Conflict,
        choice: &str,
    ) -> ApiResult<()> {
        let from_cloud = choice == "cloud";
        if conflict.field == library_core::model::conflict_field::COLLECTION_STATUS
            || conflict.field == library_core::model::conflict_field::RATING
        {
            let item = self.require_item(item_id)?;
            let mut status = item.collection_status;
            let mut rating = item.rating;
            if conflict.field == library_core::model::conflict_field::COLLECTION_STATUS
                && from_cloud
            {
                status = parse_i64(conflict.cloud_value.as_deref()).or(status);
            }
            if conflict.field == library_core::model::conflict_field::RATING && from_cloud {
                rating = parse_i64(conflict.cloud_value.as_deref()).or(rating);
            }
            self.repo.set_collection(item_id, status, rating)?;
            if !from_cloud {
                // 采用本地：把当前本地值推送云端。
                if let Some(subject_id) = item.bangumi_subject_id {
                    let payload = CollectionPayload {
                        item_id: item_id.to_owned(),
                        subject_id,
                        collection_status: status,
                        rating,
                    };
                    self.sync_queue.enqueue(
                        Some(item_id),
                        library_core::model::sync_op::COLLECTION,
                        &payload.to_json()?,
                    )?;
                }
            }
            return Ok(());
        }

        if let Some(episode) = conflict
            .field
            .strip_prefix("progress:")
            .and_then(|raw| raw.parse::<u32>().ok())
        {
            // 本地秒数与云端布尔不可比，冲突值统一是「看过 / 未看」；
            // 采用云端时保留本地秒数（本地没记录则写 1 秒占位，表示「看过了」）。
            let local_seconds = self
                .list_progress(item_id)?
                .into_iter()
                .find(|row| row.episode == episode)
                .map(|row| row.watched_seconds)
                .unwrap_or(0);
            if from_cloud {
                let watched = conflict.cloud_value.as_deref() == Some("看过");
                let seconds = if watched { local_seconds.max(1) } else { 0 };
                self.progress
                    .upsert(item_id, episode, seconds, ProgressSource::Local)?;
            } else {
                self.enqueue_progress(item_id, episode, local_seconds)?;
            }
            return Ok(());
        }

        Err(AppError::Internal(format!(
            "未知冲突字段：{}",
            conflict.field
        )))
    }

    /// 抓取并缓存条目元数据到可配置目录（ADR-009）。
    pub async fn cache_metadata(&self, item_id: &str) -> ApiResult<MetadataCacheDto> {
        let item = self.require_item(item_id)?;
        let subject_id = item.bangumi_subject_id.ok_or_else(|| {
            AppError::Validation("条目尚未绑定 Bangumi ID，无法缓存元数据".to_owned())
        })?;
        let settings = self.settings.load()?;
        let cache = MetadataCache::new(settings.metadata_cache_dir);
        let path = cache
            .refresh(
                self.client.as_ref(),
                self.metadata_index.as_ref(),
                subject_id,
            )
            .await?;
        // 元数据刚落盘，顺手判定一次成人内容标记（已判定的不会被动）。
        self.apply_nsfw_from_cache(&item);
        Ok(MetadataCacheDto {
            subject_id,
            cached_path: path.to_string_lossy().to_string(),
        })
    }

    // ---- 元数据缓存与日志目录（M5 迭代） ----

    /// 统计元数据缓存目录的条目数、文件数与占用字节。
    pub fn metadata_cache_stats(&self) -> ApiResult<CacheStatsDto> {
        let settings = self.settings.load()?;
        let dir = settings.metadata_cache_dir.clone();
        let mut stats = CacheStatsDto {
            dir: dir.to_string_lossy().to_string(),
            subject_dirs: 0,
            file_count: 0,
            total_bytes: 0,
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Ok(stats);
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            stats.subject_dirs += 1;
            let (files, bytes) = dir_usage(&path);
            stats.file_count += files;
            stats.total_bytes += bytes;
        }
        Ok(stats)
    }

    /// 清理集号漂移留下的孤立进度。
    ///
    /// 补集、换压制组、改名之后，旧集号在磁盘上已经不存在，但 `progress` 里还留着，
    /// 表现为「第 12 集已看」却选不到第 12 集。这里按当前探测到的集号集合删多余的行走：
    /// 探测失败或目录读不到时跳过该条目，宁可不清也不误删。
    pub fn cleanup_orphan_progress(&self) -> ApiResult<usize> {
        let items = self.repo.list_items(Some(ItemKind::Anime))?;
        let mut removed = 0;
        for item in items {
            let probe = self.probe(&item);
            if probe.file_count == 0 {
                // 目录不可读 / 空目录：没有可靠依据，跳过。
                continue;
            }
            let episodes: Vec<u32> = probe.files.iter().filter_map(|file| file.episode).collect();
            if episodes.is_empty() {
                continue;
            }
            removed += self.progress.delete_episodes_not_in(&item.id, &episodes)?;
        }
        tracing::info!(removed, "清理孤立进度完成");
        Ok(removed)
    }

    /// 清空元数据缓存目录下的条目子目录。
    ///
    /// 只删缓存：不动条目目录、不动数据库里的 metadata_index 记录以外的东西。
    pub fn clear_metadata_cache(&self) -> ApiResult<CacheClearDto> {
        let settings = self.settings.load()?;
        let dir = settings.metadata_cache_dir.clone();
        let mut report = CacheClearDto {
            removed_dirs: 0,
            freed_bytes: 0,
        };
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Ok(report);
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let (_, bytes) = dir_usage(&path);
            match std::fs::remove_dir_all(&path) {
                Ok(()) => {
                    report.removed_dirs += 1;
                    report.freed_bytes += bytes;
                }
                Err(err) => {
                    tracing::warn!(path = %path.display(), error = %err, "清理缓存失败");
                }
            }
        }
        tracing::info!(
            dirs = report.removed_dirs,
            bytes = report.freed_bytes,
            "已清理元数据缓存"
        );
        Ok(report)
    }

    /// 打开日志目录（不存在时先创建），便于用户取日志排查。
    pub fn open_log_dir(&self) -> ApiResult<()> {
        let dir = self.log_dir();
        std::fs::create_dir_all(&dir)
            .map_err(|err| AppError::Internal(format!("创建日志目录失败：{err}")))?;
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|err| AppError::Internal(format!("打开日志目录失败：{err}")))?;
        Ok(())
    }

    /// 实际日志目录：跟随缓存根目录（便携模式下是 `<exe>\data\logs`）。
    pub fn log_dir(&self) -> PathBuf {
        self.cache_root.join("logs")
    }

    // ---- 拖入导入（M5 迭代） ----

    /// 拖入前的落点候选：识别类型（目录可直接判断，zip 为 None）+ 可选的根目录。
    ///
    /// 前端据此决定是否需要弹窗让用户选择具体资源目录。
    pub fn import_targets(&self, paths: &[String]) -> ApiResult<ImportTargetsDto> {
        let settings = self.settings.load()?;
        // 只按第一个路径判断类型：常见用法是一次拖一个来源。
        let kind = paths
            .iter()
            .map(std::path::Path::new)
            .find(|path| path.is_dir())
            .and_then(crate::import::classify_dir);
        let roots = settings
            .resource_roots
            .iter()
            .filter(|root| kind.is_none_or(|kind| root.kind == kind))
            .map(resource_root_dto)
            .collect();
        Ok(ImportTargetsDto {
            kind: kind.map(|kind| kind.as_str().to_owned()),
            roots,
        })
    }

    /// 把拖进窗口的目录 / zip 识别成动画或游戏，剪切到对应根目录后重新扫描。
    ///
    /// `root_id` 是目标根目录的路径（根目录以路径为标识）；为空时取同类型的第一条。
    /// 单项失败不影响其它项；导入成功后立刻 scan，条目会随扫描事件出现在列表里。
    pub fn import_drop(
        &self,
        paths: &[String],
        root_id: Option<&str>,
    ) -> ApiResult<ImportReportDto> {
        let settings = self.settings.load()?;
        let staging = std::env::temp_dir().join("hashita-import");
        std::fs::create_dir_all(&staging)
            .map_err(|err| AppError::Internal(format!("创建暂存目录失败：{err}")))?;

        let mut report = ImportReportDto::default();
        for raw in paths {
            let source = PathBuf::from(raw);
            let plan = match crate::import::plan(&source, &staging) {
                Ok(plan) => plan,
                Err(err) => {
                    report.failed.push(format!("{}：{err}", source.display()));
                    continue;
                }
            };

            // 目标根：显式指定优先；否则取同类型的第一条（老行为）。
            let root = match root_id {
                Some(id) => settings
                    .resource_roots
                    .iter()
                    .find(|root| root.path.to_string_lossy() == id)
                    .cloned(),
                None => settings
                    .resource_roots
                    .iter()
                    .find(|root| root.kind == plan.kind)
                    .cloned(),
            };
            let Some(root) = root else {
                report.skipped.push(format!(
                    "{}：未配置{}目录，已跳过",
                    plan.name,
                    if plan.kind == ItemKind::Anime {
                        "动画"
                    } else {
                        "游戏"
                    }
                ));
                if let Some(dir) = &plan.cleanup {
                    std::fs::remove_dir_all(dir).ok();
                }
                continue;
            };
            if root.kind != plan.kind {
                report.failed.push(format!(
                    "{}：识别为{}，但所选目录是{}目录",
                    plan.name,
                    kind_label(plan.kind),
                    kind_label(root.kind)
                ));
                if let Some(dir) = &plan.cleanup {
                    std::fs::remove_dir_all(dir).ok();
                }
                continue;
            }

            let result = crate::import::move_into(&plan.content, &root.path, &plan.name);
            if let Some(dir) = &plan.cleanup {
                // zip 的暂存目录在搬运后已空，直接清掉。
                std::fs::remove_dir_all(dir).ok();
            }
            match result {
                Ok(target) => {
                    tracing::info!(
                        source = %source.display(),
                        target = %target.display(),
                        kind = ?plan.kind,
                        "已导入并搬入根目录"
                    );
                    report.imported.push(ImportedItemDto {
                        source: source.to_string_lossy().to_string(),
                        target: target.to_string_lossy().to_string(),
                        name: plan.name,
                        kind: plan.kind,
                    });
                }
                Err(err) => report.failed.push(format!("{}：{err}", plan.name)),
            }
        }

        if !report.imported.is_empty() {
            // 扫描失败不影响「已经搬过去」这个事实，只记录日志。
            if let Err(err) = self.scan() {
                tracing::warn!(error = %err, "导入后扫描失败");
                report.failed.push(format!("导入完成，但扫描失败：{err}"));
            }
        }
        Ok(report)
    }

    // ---- 批量操作（M5 迭代） ----

    /// 批量刷新元数据：只处理已绑定 Bangumi 的条目，逐条缓存元数据并拉取收藏。
    pub async fn refresh_metadata_batch(
        self: &Arc<Self>,
        ids: &[String],
    ) -> ApiResult<BatchRefreshDto> {
        let total = ids.len();
        let mut report = BatchRefreshDto::default();
        if total == 0 {
            return Ok(report);
        }

        let semaphore = Arc::new(tokio::sync::Semaphore::new(3));
        let mut tasks = tokio::task::JoinSet::new();
        for id in ids {
            let permit = Arc::clone(&semaphore)
                .acquire_owned()
                .await
                .map_err(|err| AppError::Internal(format!("批量刷新调度失败：{err}")))?;
            let services = Arc::clone(self);
            let id = id.clone();
            tasks.spawn(async move {
                let _permit = permit;
                let outcome = services.refresh_single(&id).await;
                (id, outcome)
            });
        }

        let mut done = 0usize;
        while let Some(joined) = tasks.join_next().await {
            done += 1;
            let (id, outcome) = match joined {
                Ok(pair) => pair,
                Err(err) => (
                    String::new(),
                    RefreshOutcome::Failed(format!("刷新任务异常：{err}")),
                ),
            };
            let ok = matches!(outcome, RefreshOutcome::Refreshed);
            match outcome {
                RefreshOutcome::Refreshed => report.refreshed += 1,
                RefreshOutcome::Skipped => report.skipped += 1,
                RefreshOutcome::Failed(message) => {
                    report.failed += 1;
                    report.messages.push(message);
                }
            }
            self.bus.publish(AppEvent::MetadataBatchProgress {
                done,
                total,
                item_id: id,
                ok,
            });
        }

        tracing::info!(
            total,
            refreshed = report.refreshed,
            skipped = report.skipped,
            failed = report.failed,
            "批量刷新完成"
        );
        Ok(report)
    }

    /// 单条刷新，供批量并发调用。
    async fn refresh_single(&self, id: &str) -> RefreshOutcome {
        let item = match self.require_item(id) {
            Ok(item) => item,
            Err(_) => return RefreshOutcome::Failed(format!("{id}：条目不存在")),
        };
        if item.bangumi_subject_id.is_none() {
            return RefreshOutcome::Skipped;
        }
        match self.refresh_item(id).await {
            Ok(()) => RefreshOutcome::Refreshed,
            Err(err) => RefreshOutcome::Failed(format!(
                "{}：{}",
                item.title,
                short_reason(&err.to_string(), 60)
            )),
        }
    }

    /// 批量移入回收站。永久删除不提供批量入口，必须逐条输入标题确认。
    pub fn trash_items(&self, ids: &[String]) -> ApiResult<BatchDeleteDto> {
        let mut report = BatchDeleteDto::default();
        for id in ids {
            let title = self
                .repo
                .get_item(id)?
                .map(|item| item.title)
                .unwrap_or_else(|| id.clone());
            match self.delete_item(id, DeleteMode::Trash, None) {
                Ok(_) => report.deleted += 1,
                Err(err) => {
                    report.failed += 1;
                    report.messages.push(format!("{title}：{err}"));
                }
            }
        }
        Ok(report)
    }

    // ---- 资源定位（M5 迭代） ----

    /// 在资源管理器里打开条目目录，或选中该条目下的某个文件。
    ///
    /// 只做「定位」，不启动文件（启动是 launcher / player 的职责）。
    pub fn open_in_explorer(&self, item_id: &str, file_name: Option<&str>) -> ApiResult<()> {
        let item = self.require_item(item_id)?;
        let folder = PathBuf::from(&item.folder_path);
        if !folder.is_dir() {
            return Err(AppError::Validation(format!(
                "条目目录不存在：{}",
                folder.display()
            )));
        }
        let folder_abs = explorer_visible_path(
            &folder
                .canonicalize()
                .map_err(|err| AppError::Internal(format!("条目目录不可访问：{err}")))?,
        );

        match file_name {
            None => {
                std::process::Command::new("explorer")
                    .arg(&folder_abs)
                    .spawn()
                    .map_err(|err| AppError::Internal(format!("打开资源管理器失败：{err}")))?;
            }
            Some(name) => {
                let target = folder.join(name);
                if !target.is_file() {
                    return Err(AppError::Validation(format!(
                        "文件不存在：{}",
                        target.display()
                    )));
                }
                // 文件名来自前端，先 canonicalize 再确认没跑出条目目录。
                let target_abs = explorer_visible_path(
                    &target
                        .canonicalize()
                        .map_err(|err| AppError::Internal(format!("文件不可访问：{err}")))?,
                );
                if !target_abs.starts_with(&folder_abs) {
                    return Err(AppError::Validation("文件不在条目目录内".to_owned()));
                }
                reveal_in_explorer(&target_abs)
                    .map_err(|err| AppError::Internal(format!("打开资源管理器失败：{err}")))?;
            }
        }
        Ok(())
    }

    // ---- 删除资源（M5，plan.md 6.5 / ADR-005） ----

    /// 删除条目对应的磁盘目录与本地记录。
    ///
    /// 默认走系统回收站；永久删除必须由调用方传入与条目标题一致的确认词。
    /// 运行中的资源一律拒绝，避免文件被占用导致删到一半。
    pub fn delete_item(
        &self,
        id: &str,
        mode: DeleteMode,
        confirm: Option<&str>,
    ) -> ApiResult<DeleteItemDto> {
        let item = self.require_item(id)?;

        if item.kind == ItemKind::Game {
            if self.launcher.running_pid(&item.id)?.is_some() {
                return Err(AppError::Validation(format!(
                    "游戏正在运行，请先退出再删除：{}",
                    item.title
                )));
            }
        } else if self
            .player
            .active()?
            .iter()
            .any(|session| session.item_id == item.id)
        {
            return Err(AppError::Validation(
                "该条目正在播放，请先关闭播放器再删除".to_owned(),
            ));
        }

        let settings = self.settings.load()?;
        let root = match item.kind {
            ItemKind::Anime => settings.anime_root.clone(),
            ItemKind::Game => settings.game_root.clone(),
            ItemKind::Video => settings
                .resource_roots
                .iter()
                .find(|root| root.kind == ItemKind::Video)
                .map(|root| root.path.clone()),
        }
        .ok_or_else(|| AppError::Validation("尚未配置对应根目录，无法校验删除位置".to_owned()))?;

        let folder = PathBuf::from(&item.folder_path);
        // 目录已不存在说明文件被手工移走：只清记录，不报错。
        if folder.exists() {
            crate::delete::ensure_inside(&folder, &root).map_err(AppError::Validation)?;
            for other in self.repo.list_items(None)? {
                if other.id == item.id {
                    continue;
                }
                // 扫描规则变化时可能出现嵌套目录，删外层会连带删掉别的条目。
                if PathBuf::from(&other.folder_path).starts_with(&folder) {
                    return Err(AppError::Validation(format!(
                        "该目录下还包含其它条目「{}」，已拒绝删除",
                        other.title
                    )));
                }
            }
        }

        if mode == DeleteMode::Permanent && confirm.unwrap_or_default().trim() != item.title.trim()
        {
            return Err(AppError::Validation(
                "永久删除不可恢复：请输入完整条目标题作为确认词".to_owned(),
            ));
        }

        let files_removed = folder.exists();
        crate::delete::remove_folder(&folder, mode, self.remover.as_ref())
            .map_err(AppError::Internal)?;
        self.repo.delete_item(&item.id)?;
        let _ = std::fs::remove_file(self.item_cover_file(&item.id));
        self.prune_category_links();
        self.bus.publish(AppEvent::LibraryItemDeleted {
            id: item.id.clone(),
            kind: item.kind,
            title: item.title.clone(),
        });
        tracing::info!(
            item = %item.id,
            mode = mode.as_str(),
            files_removed,
            "已删除资源"
        );

        Ok(DeleteItemDto {
            item_id: item.id,
            title: item.title,
            mode: mode.as_str().to_owned(),
            folder_path: item.folder_path,
            files_removed,
        })
    }

    // ---- 插件（M4 阶段 1） ----

    /// 当前生效的插件目录：设置里有自定义值则用它，否则用默认目录。
    fn plugin_host(&self) -> ApiResult<PluginHost> {
        let configured = self.settings.load()?.plugins_dir;
        let root = configured.unwrap_or_else(|| self.default_plugins_dir.clone());
        let host = PluginHost::new(root);
        if let Err(err) = host.ensure_root() {
            tracing::warn!(error = %err, root = %host.root().display(), "创建插件目录失败");
        }
        Ok(host)
    }

    pub fn plugin_overview(&self) -> ApiResult<PluginOverviewDto> {
        let host = self.plugin_host()?;
        Ok(PluginOverviewDto {
            root: host.root().to_string_lossy().to_string(),
            plugins: self.plugin_list()?,
        })
    }

    fn plugin_list(&self) -> ApiResult<Vec<PluginDto>> {
        let mut items: Vec<PluginDto> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        for entry in self.plugins.list()? {
            seen.insert(entry.id.clone());
            let dir = Path::new(&entry.manifest_path)
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_default();
            match load_manifest(&dir) {
                Ok(validated) => items.push(plugin_dto(&validated, entry.enabled, true)),
                Err(err) => items.push(PluginDto {
                    id: entry.id.clone(),
                    name: entry.id.clone(),
                    version: entry.version.clone(),
                    kind: entry.kind.clone(),
                    api_version: String::new(),
                    enabled: entry.enabled,
                    installed: true,
                    manifest_path: entry.manifest_path.clone(),
                    dir: dir.to_string_lossy().to_string(),
                    permissions: Vec::new(),
                    capabilities: Vec::new(),
                    mount: None,
                    error: Some(err.to_string()),
                }),
            }
        }

        for found in self.plugin_host()?.discover() {
            let Some(manifest) = found.manifest else {
                continue;
            };
            if seen.contains(&manifest.id) {
                continue;
            }
            items.push(PluginDto {
                id: manifest.id.clone(),
                name: manifest.name.clone(),
                version: manifest.version.clone(),
                kind: found
                    .kind
                    .map(|kind| kind.as_str().to_owned())
                    .unwrap_or_else(|| manifest.kind.clone()),
                api_version: manifest.api_version.clone(),
                enabled: false,
                installed: false,
                manifest_path: found.dir.join(MANIFEST_FILE).to_string_lossy().to_string(),
                dir: found.dir.to_string_lossy().to_string(),
                permissions: manifest.permissions.clone(),
                capabilities: manifest.capabilities.clone(),
                mount: manifest.mount.clone(),
                error: found.error,
            });
        }

        items.sort_by(|left, right| left.name.cmp(&right.name));
        Ok(items)
    }

    /// 登记一个插件目录（不复制文件，manifest_path 指向原位置）。
    pub fn plugin_install(&self, plugin_dir: &str) -> ApiResult<PluginOverviewDto> {
        let validated = load_manifest(Path::new(plugin_dir))?;
        self.plugins.upsert(
            &validated.manifest.id,
            &validated.manifest.version,
            validated.kind.as_str(),
            &validated.manifest_path.to_string_lossy(),
        )?;
        tracing::info!(plugin = %validated.manifest.id, "已登记插件");
        self.plugin_overview()
    }

    pub fn plugin_set_enabled(&self, id: &str, enabled: bool) -> ApiResult<PluginOverviewDto> {
        self.plugins.set_enabled(id, enabled)?;
        tracing::info!(plugin = id, enabled, "插件启停变更");
        self.plugin_overview()
    }

    /// 从注册表移除；插件文件保留，便于重新安装。
    pub fn plugin_uninstall(&self, id: &str) -> ApiResult<PluginOverviewDto> {
        self.plugins.remove(id)?;
        tracing::info!(plugin = id, "已卸载插件（文件保留）");
        self.plugin_overview()
    }

    /// 把插件根目录里清单合法的插件登记进注册表（默认禁用）。
    fn sync_discovered_plugins(&self) {
        let Ok(host) = self.plugin_host() else {
            return;
        };
        for found in host.discover() {
            if found.error.is_some() {
                continue;
            }
            let Some(manifest) = found.manifest else {
                continue;
            };
            match self.plugins.get(&manifest.id) {
                Ok(Some(_)) => {}
                Ok(None) => {
                    let kind = found
                        .kind
                        .map(|value| value.as_str())
                        .unwrap_or(manifest.kind.as_str());
                    let path = found.dir.join(MANIFEST_FILE).to_string_lossy().to_string();
                    if let Err(err) =
                        self.plugins
                            .upsert(&manifest.id, &manifest.version, kind, &path)
                    {
                        tracing::warn!(plugin = %manifest.id, error = %err, "登记插件失败");
                    }
                }
                Err(err) => tracing::warn!(error = %err, "读取插件注册表失败"),
            }
        }
    }

    /// 取 UI 插件入口源码：要求已安装、已启用、kind=ui，入口不超过 512 KiB。
    pub fn plugin_ui_entry(&self, id: &str) -> ApiResult<PluginEntryDto> {
        let validated = self.require_enabled_plugin(id)?;
        if validated.kind != PluginKind::Ui {
            return Err(AppError::Validation(format!(
                "插件 {id} 不是 ui 类型，不能加载到界面"
            )));
        }
        const MAX_SOURCE_BYTES: usize = 512 * 1024;
        let source = std::fs::read_to_string(&validated.entry_path).map_err(|err| {
            AppError::Internal(format!(
                "读取插件入口失败（{}）：{err}",
                validated.entry_path.display()
            ))
        })?;
        if source.len() > MAX_SOURCE_BYTES {
            return Err(AppError::Validation(format!(
                "插件入口超过 {MAX_SOURCE_BYTES} 字节，已拒绝加载"
            )));
        }
        let mount = validated.manifest.mount.clone().unwrap_or_default();
        self.bus
            .publish(AppEvent::PluginLifecycleLoaded { id: id.to_owned() });
        Ok(PluginEntryDto {
            id: id.to_owned(),
            api_version: validated.manifest.api_version.clone(),
            mount,
            source,
        })
    }

    /// 宿主 API：读取条目列表（需 read:library）。
    pub fn plugin_read_items(&self, id: &str) -> ApiResult<Vec<ItemSummaryDto>> {
        let validated = self.require_enabled_plugin(id)?;
        if !validated.has(Permission::ReadLibrary) {
            return Err(AppError::Validation(format!(
                "插件 {id} 未声明 read:library 权限"
            )));
        }
        let mut items = self.list_items(None)?;
        // 插件面板同样是「屏幕上看得见的地方」，跟着隐藏设置走。
        if self.hide_nsfw() {
            items.retain(|item| item.nsfw != NsfwState::Adult);
        }
        Ok(items)
    }

    /// 宿主 API：插件发事件（需 emit:events），统一走主干道。
    pub fn plugin_emit(&self, id: &str, name: &str, payload: serde_json::Value) -> ApiResult<()> {
        let validated = self.require_enabled_plugin(id)?;
        if !validated.has(Permission::EmitEvents) {
            return Err(AppError::Validation(format!(
                "插件 {id} 未声明 emit:events 权限"
            )));
        }
        let name = name.trim();
        if name.is_empty()
            || name.len() > 64
            || !name
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        {
            return Err(AppError::Validation(
                "事件名只能包含字母、数字、点、下划线、短横线（≤64 字符）".to_owned(),
            ));
        }
        self.bus.publish(AppEvent::PluginEmitted {
            id: id.to_owned(),
            name: name.to_owned(),
            payload,
        });
        Ok(())
    }

    /// 前端卸载 UI 插件时上报，用于生命周期事件。
    pub fn plugin_ui_unloaded(&self, id: &str) -> ApiResult<()> {
        self.bus
            .publish(AppEvent::PluginLifecycleUnloaded { id: id.to_owned() });
        Ok(())
    }

    /// 执行一次能力插件（M4 阶段 2）。
    ///
    /// 隔离由 plugin-host 的沙箱保证：指令预算、内存上限、导入白名单；
    /// 这里只做「已安装 / 已启用 / 类型正确」的前置校验与宿主能力注入。
    pub fn plugin_invoke(
        self: &Arc<Self>,
        id: &str,
        input: serde_json::Value,
    ) -> ApiResult<PluginInvocationDto> {
        let validated = self.require_enabled_plugin(id)?;
        if validated.kind != PluginKind::Capability {
            return Err(AppError::Validation(format!(
                "插件 {id} 不是 capability 类型，不能执行"
            )));
        }
        let input_text = serde_json::to_string(&input)
            .map_err(|err| AppError::Validation(format!("输入无法序列化：{err}")))?;
        let bridge = Arc::new(ServicesBridge {
            services: Arc::clone(self),
            id: id.to_owned(),
        });
        let report = self
            .plugin_runtime
            .invoke(&validated, &input_text, bridge)?;
        let output: serde_json::Value = serde_json::from_str(&report.output)
            .map_err(|err| AppError::Internal(format!("插件输出无法解析：{err}")))?;
        tracing::info!(
            plugin = id,
            duration_ms = report.duration_ms,
            fuel = report.fuel_used,
            "能力插件执行完成"
        );
        Ok(PluginInvocationDto {
            id: id.to_owned(),
            output,
            logs: report.logs,
            duration_ms: report.duration_ms,
            fuel_used: report.fuel_used,
        })
    }

    fn require_enabled_plugin(&self, id: &str) -> ApiResult<ValidatedPlugin> {
        let entry = self
            .plugins
            .get(id)?
            .ok_or_else(|| AppError::Validation(format!("插件未安装：{id}")))?;
        if !entry.enabled {
            return Err(AppError::Validation(format!("插件未启用：{id}")));
        }
        let dir = Path::new(&entry.manifest_path)
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_default();
        Ok(load_manifest(&dir)?)
    }

    // ---- 自动匹配 ----

    /// 扫描后自动匹配未绑定条目：搜索 → 绑定 → 缓存元数据 → 拉取云端。
    ///
    /// 保守策略：只有 `best_match` 足够自信且不歧义才绑定，其余记入 `unmatched`。
    pub async fn auto_match_and_pull(&self) -> ApiResult<AutoMatchReportDto> {
        if !self.client.is_authorized() {
            return Err(AppError::Sync(bangumi_sync::SyncError::NotAuthorized));
        }
        let started = std::time::Instant::now();
        let items = self.repo.list_items(None)?;
        let unbound: Vec<&LibraryItem> = items
            .iter()
            .filter(|item| item.kind != ItemKind::Video && item.bangumi_subject_id.is_none())
            .collect();
        let mut report = AutoMatchReportDto {
            unbound_scanned: unbound.len(),
            ..Default::default()
        };

        for item in unbound {
            // Bangumi 类型：2 动画 / 4 游戏。
            let subject_type = match item.kind {
                ItemKind::Anime => 2,
                ItemKind::Game => 4,
                ItemKind::Video => continue,
            };
            // 候选标题：先条目名（文件夹名），再目录内文件名派生的系列名。
            // 「壳目录」场景里文件夹名是用户随手起的，真正能对上 Bangumi 的往往是文件名。
            let mut queries: Vec<String> = vec![item.title.clone()];
            for hint in self.series_title_hints(item) {
                if !queries
                    .iter()
                    .any(|existing| existing.eq_ignore_ascii_case(&hint))
                {
                    queries.push(hint);
                }
            }

            let mut matched: Option<(String, bangumi_sync::MatchCandidate)> = None;
            let mut any_hits = false;
            let mut last_error: Option<String> = None;
            let mut network_down = false;

            for query in &queries {
                let (hits, search_error) = self.search_merged(query, subject_type).await;
                if let Some(err) = &search_error {
                    if err.contains("网络请求失败") && hits.is_empty() {
                        network_down = true;
                        break;
                    }
                    last_error = Some(err.clone());
                }
                if hits.is_empty() {
                    continue;
                }
                any_hits = true;
                // 罗马音标题靠内置对照表换成了日文名去搜索，打分也必须用同一个名字：
                // 否则搜到了正确的条目，也会因为「罗马音 vs 日文」相似度为 0 而被判不匹配。
                let scoring_title = bangumi_sync::native_title_for(query)
                    .map(str::to_owned)
                    .unwrap_or_else(|| query.clone());
                if let Some(candidate) = bangumi_sync::best_match(&scoring_title, &hits) {
                    matched = Some((query.clone(), candidate));
                    break;
                }
            }

            if network_down {
                report.messages.push(format!(
                    "网络不可用，已跳过剩余 {} 个条目的搜索；请检查代理或稍后重试",
                    report.unbound_scanned.saturating_sub(report.bound)
                ));
                break;
            }

            match matched {
                Some((query, candidate)) => {
                    match self
                        .repo
                        .bind_bangumi_subject(&item.id, Some(candidate.hit.id))
                    {
                        Ok(bound) => {
                            report.bound += 1;
                            tracing::info!(
                                title = %item.title,
                                matched_by = %query,
                                subject = candidate.hit.id,
                                score = candidate.score,
                                "自动匹配并绑定 Bangumi 条目"
                            );
                            self.bus.publish(AppEvent::LibraryItemBound {
                                id: bound.id.clone(),
                                bangumi_subject_id: bound.bangumi_subject_id,
                            });
                            // 只拉刚绑定的这一条：全部重拉一次会随条目数线性变慢。
                            match self.refresh_item(&item.id).await {
                                Ok(()) => {
                                    report.metadata_cached += 1;
                                    report.pulled += 1;
                                }
                                Err(err) => report.messages.push(format!(
                                    "{} 绑定后拉取失败：{}",
                                    item.title,
                                    short_reason(&err.to_string(), 60)
                                )),
                            }
                        }
                        Err(err) => report.unmatched.push(format!(
                            "{}（绑定失败：{}）",
                            item.title,
                            short_reason(&err.to_string(), 60)
                        )),
                    }
                }
                None => {
                    let reason = if any_hits {
                        "候选相似度不足或存在歧义".to_owned()
                    } else {
                        last_error.unwrap_or_else(|| "搜索无结果".to_owned())
                    };
                    report.unmatched.push(format!(
                        "{}（{}）",
                        item.title,
                        short_reason(&reason, 60)
                    ));
                }
            }
            // 轻微节流，避免搜索接口限流（600ms 会让条目多时体感明显变慢）。
            tokio::time::sleep(std::time::Duration::from_millis(180)).await;
        }

        // 已绑定但还没有缓存元数据的条目补一次，避免老数据一直空着。
        for item in &items {
            let Some(subject_id) = item.bangumi_subject_id else {
                continue;
            };
            if self.metadata_index.get(subject_id)?.is_some() {
                continue;
            }
            match self.cache_metadata(&item.id).await {
                Ok(_) => report.metadata_cached += 1,
                Err(err) => report
                    .messages
                    .push(format!("{} 元数据缓存失败：{err}", item.title)),
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }

        // 已绑定条目的云端数据只在启动时整体拉一次（plan.md 6.6）；
        // 这里再全量拉一遍会让「扫描 + 自动匹配」随条目数线性变慢，冲突也会重复生成。
        tracing::info!(
            elapsed_ms = started.elapsed().as_millis(),
            unbound = report.unbound_scanned,
            bound = report.bound,
            "自动匹配完成"
        );
        Ok(report)
    }

    /// 立即拉取单个条目的云端收藏与进度（详情页「拉取云端」用）。
    ///
    /// 未绑定时给出可读的校验错误；未授权由上层转成「请先授权」的提示。
    pub async fn pull_item_now(&self, item_id: &str) -> ApiResult<ItemSummaryDto> {
        self.refresh_item(item_id).await?;
        self.get_item(item_id).map(|detail| detail.item)
    }

    /// 用多个关键词变体搜索并合并结果；返回（去重后的命中, 最后一次错误）。
    async fn search_merged(
        &self,
        title: &str,
        subject_type: i64,
    ) -> (Vec<bangumi_sync::SubjectSearchHit>, Option<String>) {
        let mut merged: Vec<bangumi_sync::SubjectSearchHit> = Vec::new();
        let mut seen: HashSet<i64> = HashSet::new();
        let mut last_error = None;
        for keyword in bangumi_sync::search_keywords(title) {
            match self.client.search_subjects(keyword, subject_type).await {
                Ok(hits) => {
                    for hit in hits {
                        if seen.insert(hit.id) {
                            merged.push(hit);
                        }
                    }
                }
                Err(err) => last_error = Some(err.to_string()),
            }
            if !merged.is_empty() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        }
        (merged, last_error)
    }

    /// 手动搜索 Bangumi 条目（详情页「搜索」用）。`keyword` 为空时用条目标题。
    pub async fn search_bangumi(
        &self,
        item_id: &str,
        keyword: Option<String>,
    ) -> ApiResult<Vec<SubjectSearchHitDto>> {
        if !self.client.is_authorized() {
            return Err(AppError::Sync(bangumi_sync::SyncError::NotAuthorized));
        }
        let item = self.require_item(item_id)?;
        if item.kind == ItemKind::Video {
            return Err(AppError::Validation(
                "本地视频不支持在 Bangumi 搜索或绑定".to_owned(),
            ));
        }
        let subject_type = match item.kind {
            ItemKind::Anime => 2,
            ItemKind::Game => 4,
            ItemKind::Video => unreachable!("本地视频已在上方拒绝"),
        };
        let query = keyword
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| item.title.clone());
        let (hits, search_error) = self.search_merged(&query, subject_type).await;
        if hits.is_empty() {
            if let Some(error) = search_error {
                return Err(AppError::Sync(bangumi_sync::SyncError::Api(error)));
            }
        }
        let hide_nsfw = self.hide_nsfw();
        Ok(hits
            .into_iter()
            // 开关打开时不返回成人条目：搜索面板里的封面本身就会暴露内容。
            .filter(|hit| !(hide_nsfw && hit.nsfw))
            .map(|hit| SubjectSearchHitDto {
                id: hit.id,
                name: hit.name,
                name_cn: hit.name_cn,
                score: hit.score,
            })
            .collect())
    }

    /// 绑定后立即拉取该条目的云端收藏并缓存元数据。
    pub async fn refresh_item(&self, item_id: &str) -> ApiResult<()> {
        if !self.client.is_authorized() {
            return Err(AppError::Sync(bangumi_sync::SyncError::NotAuthorized));
        }
        let item = self.require_item(item_id)?;
        let Some(subject_id) = item.bangumi_subject_id else {
            return Err(AppError::Validation("条目尚未绑定 Bangumi ID".to_owned()));
        };
        let local = LocalCollection {
            item_id: item.id.clone(),
            subject_id,
            collection_status: item.collection_status,
            rating: item.rating,
            collection_updated_at: item.collection_updated_at.clone(),
        };
        let local_progress = self.local_progress(&item, subject_id)?;
        let report = self.sync_engine.pull_item(&local, &local_progress).await?;
        for conflict in &report.conflicts {
            self.bus.publish(AppEvent::SyncConflictDetected {
                item_id: item.id.clone(),
                field: conflict.field.clone(),
            });
        }
        if report.imported_collection {
            self.bus.publish(AppEvent::LibraryItemUpdated {
                id: item.id.clone(),
                kind: item.kind,
                title: item.title.clone(),
                folder_path: item.folder_path.clone(),
            });
        }
        self.cache_metadata(item_id).await?;
        Ok(())
    }

    // ---- Bangumi OAuth ----

    pub fn bangumi_status(&self) -> ApiResult<BangumiStatusDto> {
        let token = self.token_store.load()?;
        let using_builtin = self.using_builtin_app();
        let config = self.settings.bangumi_config()?;
        Ok(BangumiStatusDto {
            authorized: token.is_some(),
            expires_at: token.and_then(|value| value.expires_at),
            has_credentials: config.is_some(),
            // 内置应用不把凭据回传给前端，界面上也就无从展示或篡改。
            client_id: if using_builtin {
                None
            } else {
                config.as_ref().map(|value| value.client_id.clone())
            },
            redirect_uri: config
                .as_ref()
                .map(|value| value.redirect_uri.clone())
                .filter(|_| !using_builtin),
            using_builtin_app: using_builtin,
        })
    }

    /// 当前构建是否内置了 Bangumi 应用（内置后凭据不可修改）。
    fn using_builtin_app(&self) -> bool {
        self.settings.builtin_bangumi_embedded()
    }

    /// 当前登录账号的资料（昵称、头像、ID）；未授权时返回 authorized=false。
    ///
    /// 有 token 但网络不通（未开代理 / 断网）时**不再报错**：用上次缓存的资料兜底并标记
    /// `offline = true`，否则侧栏卡片会误显示成「未授权」，与账号页的状态自相矛盾。
    pub async fn bangumi_account(&self) -> ApiResult<AccountDto> {
        let token = self.token_store.load()?;
        let Some(token) = token else {
            return Ok(AccountDto {
                authorized: false,
                id: None,
                username: None,
                nickname: None,
                avatar_url: None,
                expires_at: None,
                offline: false,
            });
        };
        match self.client.fetch_me().await {
            Ok(profile) => {
                let cached = crate::settings::CachedAccount {
                    id: profile.id,
                    username: profile.username.clone(),
                    nickname: profile.nickname.clone(),
                    avatar_url: profile.avatar_url.clone(),
                };
                if let Err(err) = self.settings.save_cached_account(&cached) {
                    tracing::warn!(error = %err, "缓存账号资料失败");
                }
                Ok(AccountDto {
                    authorized: true,
                    id: Some(profile.id),
                    username: Some(profile.username),
                    nickname: Some(profile.nickname),
                    avatar_url: profile.avatar_url,
                    expires_at: token.expires_at,
                    offline: false,
                })
            }
            // token 已失效：如实回报未授权，避免 UI 一直显示旧账号。
            Err(bangumi_sync::SyncError::NotAuthorized) => Ok(AccountDto {
                authorized: false,
                id: None,
                username: None,
                nickname: None,
                avatar_url: None,
                expires_at: None,
                offline: false,
            }),
            Err(err) => {
                tracing::warn!(error = %err, "读取 Bangumi 账号资料失败，改用缓存资料");
                let cached = self.settings.load_cached_account()?;
                Ok(AccountDto {
                    authorized: true,
                    id: cached.as_ref().map(|account| account.id),
                    username: cached.as_ref().map(|account| account.username.clone()),
                    nickname: cached.as_ref().map(|account| account.nickname.clone()),
                    avatar_url: cached
                        .as_ref()
                        .and_then(|account| account.avatar_url.clone()),
                    expires_at: token.expires_at,
                    offline: true,
                })
            }
        }
    }

    /// 搜索结果的右侧预览：条目概览 + 标签 + 关联条目 + 封面。
    ///
    /// 关联条目和封面都是「有更好」的附加信息，单独失败不影响主体字段。
    pub async fn bangumi_subject_preview(&self, subject_id: i64) -> ApiResult<SubjectPreviewDto> {
        if !self.client.is_authorized() {
            return Err(AppError::Sync(bangumi_sync::SyncError::NotAuthorized));
        }
        let meta = self.client.fetch_subject_metadata(subject_id).await?;
        let text = |key: &str| {
            meta.get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };

        let related = match self.client.fetch_related_subjects(subject_id).await {
            Ok(rows) => rows
                .into_iter()
                .map(|row| PreviewRelatedDto {
                    id: row.id,
                    name: row.name,
                    name_cn: row.name_cn,
                    relation: row.relation,
                    subject_type: row.subject_type,
                })
                .collect(),
            Err(err) => {
                tracing::debug!(error = %err, subject = subject_id, "关联条目读取失败");
                Vec::new()
            }
        };

        let cover = match bangumi_sync::cover_url(&meta) {
            Some(url) => match self.client.fetch_bytes(url).await {
                Ok(bytes) if !bytes.is_empty() => Some(crate::cover::data_url(&bytes)),
                Ok(_) => None,
                Err(err) => {
                    tracing::debug!(error = %err, subject = subject_id, "预览封面下载失败");
                    None
                }
            },
            None => None,
        };

        let tags = meta
            .get("tags")
            .and_then(serde_json::Value::as_array)
            .map(|rows| {
                rows.iter()
                    .take(12)
                    .filter_map(|row| {
                        Some(PreviewTagDto {
                            name: row.get("name")?.as_str()?.to_owned(),
                            count: row.get("count").and_then(serde_json::Value::as_i64)?,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();

        let rating = meta.get("rating");
        Ok(SubjectPreviewDto {
            id: subject_id,
            name: text("name"),
            name_cn: text("name_cn"),
            summary: text("summary"),
            subject_type: meta
                .get("type")
                .and_then(serde_json::Value::as_i64)
                .unwrap_or_default(),
            date: meta
                .get("date")
                .and_then(serde_json::Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_owned),
            eps: meta.get("eps").and_then(serde_json::Value::as_i64),
            score: rating
                .and_then(|row| row.get("score"))
                .and_then(serde_json::Value::as_f64),
            rank: rating
                .and_then(|row| row.get("rank"))
                .and_then(serde_json::Value::as_i64),
            rating_total: rating
                .and_then(|row| row.get("total"))
                .and_then(serde_json::Value::as_i64)
                .unwrap_or_default(),
            tags,
            related,
            cover,
            url: format!("https://bgm.tv/subject/{subject_id}"),
        })
    }

    /// 退出前把播放进度落一次库。
    ///
    /// 进度是每秒轮询写入的，正常退出最多丢不到一秒；这里补最后一跳，
    /// 顺带覆盖「刚关掉播放器就退出」的情况——那一跳会把会话结束事件发出去。
    /// 故意不额外入同步队列：半集进度不该被当成「看过」推到云端。
    pub fn flush_before_exit(&self) {
        let mut finished_any = false;
        match self.player.check_once() {
            Ok(finished) => finished_any |= !finished.is_empty(),
            Err(err) => tracing::warn!(error = %err, "退出前刷新播放进度失败"),
        }
        // 内嵌引擎运行在本进程内：退出前先停止并做最后一次会话收尾/进度落盘，再释放 libmpv。
        let embedded_active = self
            .player
            .active()
            .map(|sessions| sessions.iter().any(|session| session.pid == EMBEDDED_PID))
            .unwrap_or(false);
        if embedded_active {
            if let Err(err) = self.embedded.stop_playback() {
                tracing::debug!(error = %err, "退出前停止内嵌播放器失败");
            }
            match self.player.check_once() {
                Ok(finished) => finished_any |= !finished.is_empty(),
                Err(err) => tracing::warn!(error = %err, "退出前收尾内嵌播放会话失败"),
            }
        }
        if finished_any {
            // 会话结束事件由后台订阅任务入队，给它一点时间跑完再让进程退出。
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        // 先释放预览帧句柄（独立 libmpv），再释放主引擎。
        if let Ok(mut guard) = self.thumbnailer.lock() {
            let _ = guard.take();
        }
        if self.embedded.is_initialized() {
            self.embedded.shutdown();
            tracing::info!("退出前已释放内嵌播放器资源");
        }
    }

    // ---- 成人内容标记（NSFW） ----

    /// 是否隐藏成人内容条目。读不到设置时按「隐藏」处理。
    pub fn hide_nsfw(&self) -> bool {
        self.settings
            .load()
            .map(|settings| settings.hide_nsfw)
            .unwrap_or(true)
    }

    /// 人工裁定某个条目是否成人内容。人工结果不会被后续自动判定覆盖。
    pub fn set_item_nsfw(&self, id: &str, state: NsfwState) -> ApiResult<ItemSummaryDto> {
        let item = self.repo.set_nsfw(id, state)?;
        tracing::info!(item = %item.id, state = state.as_str(), "人工设置成人内容标记");
        Ok(self.to_summary(&item))
    }

    /// 待人工裁定的条目：只有「未判定」的才需要选。
    ///
    /// 已经由元数据自动判定的（safe / adult）不再出现在列表里，
    /// 否则用户要在一堆已经处理好的条目里翻找。
    pub fn nsfw_candidates(&self) -> ApiResult<Vec<ItemSummaryDto>> {
        let mut items: Vec<ItemSummaryDto> = self
            .list_items(None)?
            .into_iter()
            .filter(|item| item.nsfw == NsfwState::Unknown)
            .collect();
        items.sort_by(|left, right| left.title.cmp(&right.title));
        Ok(items)
    }

    /// 设置页「成人内容 · 条目管理」用：返回全部条目及其当前标记。
    ///
    /// 只查库、不逐条探测目录；不受「隐藏成人内容」开关影响（成人条目也要返回），
    /// 否则隐藏后无法在管理页里把误判的条目改回正常。
    pub fn nsfw_items(&self) -> ApiResult<Vec<ItemCandidateDto>> {
        let mut items: Vec<ItemCandidateDto> = self
            .repo
            .list_items(None)?
            .into_iter()
            .map(candidate_from)
            .collect();
        items.sort_by_key(|item| item.title.to_lowercase());
        Ok(items)
    }

    /// 用**已缓存**的 subject.json 重新判定成人内容，不联网。
    ///
    /// 只处理「未判定」的条目：人工裁定与已判定的一律不动。
    /// 老库里的条目都靠这一步补判，否则永远是 unknown、永远留在候选列表里。
    pub fn rescan_nsfw(&self) -> ApiResult<NsfwRescanDto> {
        let mut report = NsfwRescanDto::default();
        for item in self.repo.list_items(None)? {
            if item.nsfw != NsfwState::Unknown {
                report.skipped += 1;
                continue;
            }
            let Some(subject_id) = item.bangumi_subject_id else {
                report.unmatched += 1;
                continue;
            };
            let settings = self.settings.load()?;
            let cache = MetadataCache::new(settings.metadata_cache_dir);
            let Some(state) = nsfw_from_subject_file(&cache.subject_file(subject_id)) else {
                // 还没缓存过元数据，无从判定。
                report.unmatched += 1;
                continue;
            };
            self.repo.set_nsfw(&item.id, state)?;
            match state {
                NsfwState::Adult => report.adult += 1,
                _ => report.safe += 1,
            }
        }
        tracing::info!(
            adult = report.adult,
            safe = report.safe,
            skipped = report.skipped,
            unmatched = report.unmatched,
            "成人内容标记重新判定完成"
        );
        Ok(report)
    }

    /// 依据已缓存的元数据自动判定（仅在未判定时写入）。
    fn apply_nsfw_from_cache(&self, item: &LibraryItem) {
        if item.nsfw != NsfwState::Unknown {
            return;
        }
        let Some(subject_id) = item.bangumi_subject_id else {
            return;
        };
        let Ok(settings) = self.settings.load() else {
            return;
        };
        let cache = MetadataCache::new(settings.metadata_cache_dir);
        let Some(state) = nsfw_from_subject_file(&cache.subject_file(subject_id)) else {
            return;
        };
        match self.repo.set_nsfw(&item.id, state) {
            Ok(_) => {
                tracing::info!(item = %item.id, state = state.as_str(), "自动判定成人内容标记")
            }
            Err(err) => tracing::warn!(item = %item.id, error = %err, "写入成人内容标记失败"),
        }
    }

    /// 是否已经提示过「关窗只是隐藏到托盘」。
    pub fn tray_hint_shown(&self) -> bool {
        self.settings.tray_hint_shown()
    }

    /// 记录已提示过托盘的说明。
    pub fn mark_tray_hint_shown(&self) {
        if let Err(err) = self.settings.mark_tray_hint_shown() {
            tracing::warn!(error = %err, "记录托盘提示标记失败");
        }
    }

    /// 关闭主窗口时是否留驻托盘。读不到设置时按留驻处理。
    pub fn close_to_tray(&self) -> bool {
        self.settings
            .load()
            .map(|settings| settings.close_to_tray)
            .unwrap_or(true)
    }

    /// 检查是否有新版本。优先走官方更新器（可安装），失败退回发布页检查（只能提示）。
    pub async fn check_update(
        &self,
        app: &tauri::AppHandle,
        current_version: &str,
    ) -> ApiResult<UpdateCheckDto> {
        crate::update::check(
            app,
            current_version,
            self.config_provider.proxy().as_deref(),
        )
        .await
    }

    /// 用系统默认浏览器打开 http(s) 链接。
    pub fn open_external(&self, url: &str) -> ApiResult<()> {
        let trimmed = url.trim();
        if !(trimmed.starts_with("https://") || trimmed.starts_with("http://")) {
            return Err(AppError::Validation("只允许打开 http(s) 链接".to_owned()));
        }
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .spawn()
            .map_err(|err| AppError::Internal(format!("打开浏览器失败：{err}")))?;
        Ok(())
    }

    /// 丢弃一条待推送记录（只删本地队列，不影响云端）。
    pub fn discard_sync_entry(&self, id: &str) -> ApiResult<bool> {
        let removed = self.sync_queue.delete(id)?;
        if !removed {
            return Err(AppError::Validation(
                "队列记录不存在（可能已被推送或清理）".to_owned(),
            ));
        }
        tracing::info!(entry = id, "已移除同步队列记录");
        Ok(true)
    }

    /// 保存 App ID / Secret / 回调地址（三者全空则清除）。
    pub fn save_bangumi_config(&self, input: &BangumiConfigInput) -> ApiResult<BangumiStatusDto> {
        self.settings.save_bangumi(
            &input.client_id,
            &input.client_secret,
            &input.redirect_uri,
            &input.proxy,
        )?;
        self.bangumi_status()
    }

    pub fn bangumi_logout(&self) -> ApiResult<BangumiStatusDto> {
        self.token_store.clear()?;
        tracing::info!("已清除 Bangumi 授权");
        self.bus
            .publish(AppEvent::BangumiAuthChanged { authorized: false });
        self.bangumi_status()
    }

    /// 走完整 OAuth：打开浏览器 → 本地回调 → 换 token → 存入凭据管理器。
    pub async fn bangumi_authorize(&self) -> ApiResult<BangumiStatusDto> {
        let config = self.config_provider.oauth_config()?;
        let state = uuid::Uuid::new_v4().to_string();
        let url = bangumi_sync::build_authorize_url(&config, &state);
        tracing::info!(redirect = %config.redirect_uri, "开始 Bangumi 授权");
        bangumi_sync::open_browser(&url)?;

        let redirect = config.redirect_uri.clone();
        let expected = state.clone();
        // 等回调是阻塞操作，放到阻塞线程；超时 180 秒。
        let code = tauri::async_runtime::spawn_blocking(move || {
            bangumi_sync::wait_for_callback(
                &redirect,
                &expected,
                std::time::Duration::from_secs(180),
            )
        })
        .await
        .map_err(|err| AppError::Join(err.to_string()))??;

        let token = bangumi_sync::http_client::exchange_code_with_client(
            &config,
            &code,
            self.config_provider.proxy().as_deref(),
        )
        .await?;
        self.token_store.save(token)?;
        tracing::info!("Bangumi 授权成功");
        self.bus
            .publish(AppEvent::BangumiAuthChanged { authorized: true });
        self.bangumi_status()
    }

    /// 兜底：浏览器已跳转但本地监听没收到时，粘贴回调地址（或授权码）完成授权。
    pub async fn bangumi_complete_manual(&self, callback: &str) -> ApiResult<BangumiStatusDto> {
        let config = self.config_provider.oauth_config()?;
        let code = bangumi_sync::extract_code(callback)
            .ok_or_else(|| AppError::Validation("未能从输入中解析出授权码".to_owned()))?;
        let token = bangumi_sync::http_client::exchange_code_with_client(
            &config,
            &code,
            self.config_provider.proxy().as_deref(),
        )
        .await?;
        self.token_store.save(token)?;
        tracing::info!("Bangumi 授权成功（手动回调）");
        self.bus
            .publish(AppEvent::BangumiAuthChanged { authorized: true });
        self.bangumi_status()
    }

    /// 播放器路径或参数模板变化时替换后端；两者都参与比较，避免改了模板却复用旧后端。
    fn ensure_player_backend(&self, choice: PlayerBackendChoice) -> ApiResult<()> {
        let mut guard = self
            .player_backend_path
            .lock()
            .map_err(|_| AppError::Internal("播放器后端状态不可用".to_owned()))?;
        if guard.as_ref() == Some(&choice) {
            return Ok(());
        }
        let backend: Arc<dyn PlayerBackend> = match &choice {
            PlayerBackendChoice::Embedded => Arc::clone(&self.embedded_backend),
            PlayerBackendChoice::System => Arc::new(SystemDefaultPlayer::new()),
            PlayerBackendChoice::External(path, template) => {
                Arc::new(ExternalPlayerAdapter::new(path.clone()).with_arguments(template))
            }
        };
        self.player.set_backend(backend)?;
        *guard = Some(choice);
        Ok(())
    }

    fn require_item(&self, id: &str) -> ApiResult<LibraryItem> {
        self.repo
            .get_item(id)?
            .ok_or_else(|| AppError::Core(CoreError::ItemNotFound(id.to_owned())))
    }

    fn to_summary(&self, item: &LibraryItem) -> ItemSummaryDto {
        let probe = self.probe(item);
        summary_from(item, &probe)
    }

    /// 目录内文件名派生的系列标题（最多 2 个），用于「壳目录」匹配兜底。
    fn series_title_hints(&self, item: &LibraryItem) -> Vec<String> {
        if item.kind != ItemKind::Anime {
            return Vec::new();
        }
        let folder = PathBuf::from(&item.folder_path);
        match self
            .anime
            .dominant_series_titles(&folder, item.file_filter.as_deref(), 2)
        {
            Ok(titles) => titles,
            Err(err) => {
                tracing::warn!(path = %item.folder_path, error = %err, "读取目录内文件名失败");
                Vec::new()
            }
        }
    }

    /// 探测失败不应让列表/详情整体失败：记录告警并退化为空媒体信息。
    /// 绑定条目在 Bangumi 上的总集数，用于校正分季集号偏移。
    ///
    /// 只读本地缓存：探测是高频路径（列表每次刷新都会跑一遍），
    /// 不能为了一个数字去发网络请求。没绑定或没缓存时返回 None。
    fn first_season_episodes(&self, item: &LibraryItem) -> Option<u32> {
        let subject_id = item.bangumi_subject_id?;
        let settings = self.settings.load().ok()?;
        let cache = MetadataCache::new(settings.metadata_cache_dir);
        let raw = std::fs::read(cache.subject_file(subject_id)).ok()?;
        let value: serde_json::Value = serde_json::from_slice(&raw).ok()?;
        episode_count(&value)
    }

    /// 按条目类型选择对应扫描器的文件探测；失败时原样返回错误给调用方处理。
    fn probe_result(&self, item: &LibraryItem) -> library_core::Result<MediaProbe> {
        let folder = PathBuf::from(&item.folder_path);
        match item.kind {
            ItemKind::Anime => {
                let hint = self.first_season_episodes(item);
                self.anime
                    .probe_with_hint(&folder, item.file_filter.as_deref(), hint)
            }
            ItemKind::Game => self.game.probe(&folder),
            ItemKind::Video => self.video.probe(&folder, item.file_filter.as_deref()),
        }
    }

    fn probe(&self, item: &LibraryItem) -> MediaProbe {
        let result = self.probe_result(item);
        match result {
            Ok(probe) => probe,
            Err(err) => {
                tracing::warn!(path = %item.folder_path, error = %err, "媒体探测失败");
                MediaProbe::empty()
            }
        }
    }

    fn settings_to_dto(&self, settings: AppSettings) -> SettingsDto {
        // 内置应用时既不回传 App ID，也不回传回调地址，避免前端出现可编辑入口。
        let builtin = self.settings.builtin_bangumi_embedded();
        SettingsDto {
            anime_root: settings
                .anime_root
                .map(|path| path.to_string_lossy().to_string()),
            game_root: settings
                .game_root
                .map(|path| path.to_string_lossy().to_string()),
            resource_roots: settings
                .resource_roots
                .iter()
                .map(resource_root_dto)
                .collect(),
            metadata_cache_dir: settings.metadata_cache_dir.to_string_lossy().to_string(),
            default_metadata_cache_dir: self
                .cache_root
                .join("metadata")
                .to_string_lossy()
                .to_string(),
            metadata_cache_dir_is_default: settings.metadata_cache_dir_is_default,
            player_path: settings
                .player_path
                .map(|path| path.to_string_lossy().to_string()),
            player_args: settings
                .player_args
                .unwrap_or_else(|| crate::settings::DEFAULT_PLAYER_ARGS.to_owned()),
            playback_mode: settings.playback_mode.as_str().to_owned(),
            bangumi_client_id: if builtin {
                None
            } else {
                settings.bangumi_client_id
            },
            bangumi_has_secret: if builtin {
                true
            } else {
                settings.bangumi_client_secret.is_some()
            },
            bangumi_builtin: builtin,
            bangumi_redirect_uri: if builtin {
                None
            } else {
                settings.bangumi_redirect_uri
            },
            bangumi_proxy: settings.bangumi_proxy,
            bangumi_default_redirect_uri: DEFAULT_BANGUMI_REDIRECT_URI.to_owned(),
            plugins_dir: settings
                .plugins_dir
                .map(|path| path.to_string_lossy().to_string()),
            default_plugins_dir: self.default_plugins_dir.to_string_lossy().to_string(),
            close_to_tray: settings.close_to_tray,
            hide_nsfw: settings.hide_nsfw,
        }
    }
}

fn is_active_status(status: MpvStatus) -> bool {
    matches!(
        status,
        MpvStatus::Opening | MpvStatus::Playing | MpvStatus::Paused
    )
}

fn player_status_str(status: MpvStatus) -> &'static str {
    match status {
        MpvStatus::Idle => "idle",
        MpvStatus::Opening => "opening",
        MpvStatus::Playing => "playing",
        MpvStatus::Paused => "paused",
        MpvStatus::Stopped => "stopped",
        MpvStatus::Ended => "ended",
        MpvStatus::Error => "error",
    }
}

fn track_kind_str(kind: TrackKind) -> &'static str {
    match kind {
        TrackKind::Video => "video",
        TrackKind::Audio => "audio",
        TrackKind::Subtitle => "subtitle",
        TrackKind::Unknown => "unknown",
    }
}

fn parse_track_kind(raw: &str) -> ApiResult<TrackKind> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "audio" | "aid" => Ok(TrackKind::Audio),
        "subtitle" | "sub" | "sid" => Ok(TrackKind::Subtitle),
        "video" | "vid" => Ok(TrackKind::Video),
        other => Err(AppError::Player(PlayerError::MpvInvalidArgument(format!(
            "未知轨道类型：{other}"
        )))),
    }
}

fn track_dto(track: &TrackInfo) -> PlayerTrackDto {
    PlayerTrackDto {
        id: track.id,
        kind: track_kind_str(track.kind).to_owned(),
        title: track.title.clone(),
        lang: track.lang.clone(),
        codec: track.codec.clone(),
        selected: track.selected,
        default: track.default,
        forced: track.forced,
        external: track.external,
        external_file_name: track.external_filename.clone(),
    }
}

fn track_payload(track: &TrackInfo) -> PlayerTrackPayload {
    PlayerTrackPayload {
        id: track.id,
        kind: track_kind_str(track.kind).to_owned(),
        title: track.title.clone(),
        lang: track.lang.clone(),
        codec: track.codec.clone(),
        selected: track.selected,
        default: track.default,
        forced: track.forced,
        external: track.external,
        external_filename: track.external_filename.clone(),
    }
}

fn video_track_info(state: &MpvState) -> (Option<i64>, Option<String>) {
    let selected = state
        .tracks
        .iter()
        .find(|track| track.kind == TrackKind::Video && track.selected);
    let any_video = selected.or_else(|| {
        state
            .tracks
            .iter()
            .find(|track| track.kind == TrackKind::Video)
    });
    (
        state
            .video_track_id
            .or_else(|| any_video.map(|track| track.id)),
        any_video.and_then(|track| track.codec.clone()),
    )
}

fn player_state_from_engine(
    mode: &str,
    state: Option<&MpvState>,
    info: Option<&EmbeddedSessionInfo>,
) -> PlayerStateDto {
    match state {
        Some(state) => PlayerStateDto {
            mode: mode.to_owned(),
            active: is_active_status(state.status),
            status: player_status_str(state.status).to_owned(),
            item_id: info.map(|info| info.item_id.clone()),
            episode: info.map(|info| info.episode),
            file_name: info.map(|info| info.file_name.clone()),
            position_seconds: state.position_seconds,
            duration_seconds: state.duration_seconds,
            paused: state.paused,
            volume: state.volume,
            muted: state.muted,
            speed: state.speed,
            fullscreen: state.fullscreen,
            audio_track_id: state.audio_track_id,
            subtitle_track_id: state.subtitle_track_id,
            video_track_id: state.video_track_id,
            hwdec: state.hwdec.clone(),
            error: state.error.clone(),
            tracks: state.tracks.iter().map(track_dto).collect(),
        },
        None => PlayerStateDto {
            mode: mode.to_owned(),
            active: false,
            status: "idle".to_owned(),
            item_id: None,
            episode: None,
            file_name: None,
            position_seconds: None,
            duration_seconds: None,
            paused: false,
            volume: 100.0,
            muted: false,
            speed: 1.0,
            fullscreen: false,
            audio_track_id: None,
            subtitle_track_id: None,
            video_track_id: None,
            hwdec: None,
            error: None,
            tracks: Vec::new(),
        },
    }
}

/// 批量刷新时单条的结果，用于汇总与进度事件。
enum RefreshOutcome {
    Refreshed,
    Skipped,
    Failed(String),
}

/// 递归统计目录下的文件数与总字节数（跳过不可读项）。
fn dir_usage(dir: &Path) -> (usize, u64) {
    let mut files = 0usize;
    let mut bytes = 0u64;
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (files, bytes);
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.metadata() {
            Ok(meta) if meta.is_dir() => {
                let (inner_files, inner_bytes) = dir_usage(&path);
                files += inner_files;
                bytes += inner_bytes;
            }
            Ok(meta) => {
                files += 1;
                bytes += meta.len();
            }
            Err(_) => {}
        }
    }
    (files, bytes)
}

/// 把错误压成一行短提示，供列表/横幅展示；完整信息在日志里。
fn short_reason(raw: &str, limit: usize) -> String {
    let line = raw.lines().next().unwrap_or(raw).trim();
    if line.chars().count() <= limit {
        return line.to_owned();
    }
    let mut out: String = line.chars().take(limit).collect();
    out.push('…');
    out
}

fn plugin_dto(validated: &ValidatedPlugin, enabled: bool, installed: bool) -> PluginDto {
    PluginDto {
        id: validated.manifest.id.clone(),
        name: validated.manifest.name.clone(),
        version: validated.manifest.version.clone(),
        kind: validated.kind.as_str().to_owned(),
        api_version: validated.manifest.api_version.clone(),
        enabled,
        installed,
        manifest_path: validated.manifest_path.to_string_lossy().to_string(),
        dir: validated.dir.to_string_lossy().to_string(),
        permissions: validated
            .permissions
            .iter()
            .map(|permission| permission.as_str().to_owned())
            .collect(),
        capabilities: validated.manifest.capabilities.clone(),
        mount: validated.manifest.mount.clone(),
        error: None,
    }
}

/// 只查库就能给出的条目字段：列表级展示不再逐条探测目录。
fn candidate_from(item: LibraryItem) -> ItemCandidateDto {
    ItemCandidateDto {
        id: item.id,
        kind: item.kind,
        title: item.title,
        folder_path: item.folder_path,
        nsfw: item.nsfw,
    }
}

/// FNV-1a 64 位哈希：只用于缩略图缓存文件名，不需要密码学强度。
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325_u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// 自动连播生效值：条目显式设置优先；未设置时动画默认开、本地视频默认关。
fn auto_next_enabled(item: &LibraryItem) -> bool {
    item.auto_next.unwrap_or(item.kind != ItemKind::Video)
}

fn summary_from(item: &LibraryItem, probe: &MediaProbe) -> ItemSummaryDto {
    ItemSummaryDto {
        id: item.id.clone(),
        kind: item.kind,
        title: item.title.clone(),
        bangumi_subject_id: item.bangumi_subject_id,
        folder_path: item.folder_path.clone(),
        created_at: item.created_at.clone(),
        updated_at: item.updated_at.clone(),
        collection_status: item.collection_status,
        rating: item.rating,
        collection_updated_at: item.collection_updated_at.clone(),
        nsfw: item.nsfw,
        auto_next: auto_next_enabled(item),
        media: MediaSummaryDto {
            file_count: probe.file_count,
            episode_hint: probe.episode_hint.clone(),
        },
    }
}

/// 轮播封面收集：先直属条目，再逐个子分类递归；达到上限即停，避免深树全量遍历。
fn collect_preview_ids(
    category_id: &str,
    direct: &HashMap<String, Vec<String>>,
    children: &HashMap<String, Vec<String>>,
    allowed: &HashSet<String>,
    limit: usize,
    out: &mut Vec<String>,
) {
    if out.len() >= limit {
        return;
    }
    if let Some(ids) = direct.get(category_id) {
        for id in ids {
            if out.len() >= limit {
                return;
            }
            if allowed.contains(id) {
                out.push(id.clone());
            }
        }
    }
    if let Some(kids) = children.get(category_id) {
        for kid in kids {
            collect_preview_ids(kid, direct, children, allowed, limit, out);
            if out.len() >= limit {
                return;
            }
        }
    }
}

/// 分类深度：根为 1。父链断裂（数据异常）时按已走过的层数返回，不报错。
fn category_depth(index: &HashMap<String, &Category>, category: &Category) -> i64 {
    let mut depth = 1_i64;
    let mut current = category.parent_id.clone();
    while let Some(parent_id) = current {
        let Some(parent) = index.get(&parent_id) else {
            break;
        };
        depth += 1;
        current = parent.parent_id.clone();
        if depth > 64 {
            break;
        }
    }
    depth
}

/// 从 subject.json 取总集数；`eps` 缺失时退回 `total_episodes`。
fn episode_count(value: &serde_json::Value) -> Option<u32> {
    for key in ["eps", "total_episodes"] {
        if let Some(count) = value.get(key).and_then(serde_json::Value::as_u64) {
            if count > 0 {
                return u32::try_from(count).ok();
            }
        }
    }
    None
}

/// Bangumi 没标 `nsfw`、但标签能看出来的成人向标记。
const NSFW_TAGS: &[&str] = &[
    "r18",
    "18禁",
    "18+",
    "エロ",
    "成人向",
    "里番",
    "抜きゲー",
    "nsfw",
    "アダルト",
    "性的描写",
];

/// 读缓存的 subject.json 判定成人内容；文件不存在或解析失败时返回 None（保持未判定）。
fn nsfw_from_subject_file(path: &Path) -> Option<NsfwState> {
    let raw = std::fs::read(path).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    Some(nsfw_from_subject_json(&value))
}

/// 判定规则：`nsfw == true` 直接成人；否则看标签；
/// 都没有则算正常——能拿到元数据就说明这条已经被看过一遍了。
fn nsfw_from_subject_json(value: &serde_json::Value) -> NsfwState {
    if value.get("nsfw").and_then(serde_json::Value::as_bool) == Some(true) {
        return NsfwState::Adult;
    }
    let tagged = value
        .get("tags")
        .and_then(serde_json::Value::as_array)
        .map(|tags| {
            tags.iter()
                .filter_map(|tag| tag.get("name").and_then(serde_json::Value::as_str))
                .any(|name| {
                    let lower = name.to_lowercase();
                    NSFW_TAGS.iter().any(|mark| lower.contains(mark))
                })
        })
        .unwrap_or(false);
    if tagged {
        NsfwState::Adult
    } else {
        NsfwState::Safe
    }
}

fn parse_i64(raw: Option<&str>) -> Option<i64> {
    raw.and_then(|value| value.trim().parse::<i64>().ok())
}

fn binding_dto(item: &LibraryItem, config: &launcher::GameLaunchConfig) -> GameBindingDto {
    let folder = PathBuf::from(&item.folder_path);
    let resolved = config.resolved_exe(&folder);
    GameBindingDto {
        exe_path: config.exe_path.clone(),
        exe_exists: resolved.is_file(),
        resolved_exe_path: resolved.to_string_lossy().to_string(),
        args: config.args.clone(),
        working_dir: config.working_dir.clone(),
        last_launched_at: config.last_launched_at.clone(),
        last_pid: config.last_pid,
    }
}

/// 根目录转 DTO：路径即标识，label 取最后一段目录名。
fn resource_root_dto(root: &ResourceRoot) -> ResourceRootDto {
    let path = root.path.to_string_lossy().to_string();
    let label = root
        .path
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());
    ResourceRootDto {
        path,
        kind: root.kind.as_str().to_owned(),
        label,
    }
}

fn kind_label(kind: ItemKind) -> &'static str {
    match kind {
        ItemKind::Anime => "动画",
        ItemKind::Game => "游戏",
        ItemKind::Video => "本地视频",
    }
}

/// 把同类型的多次扫描结果合并成一份（多根目录时用）。
fn merge_scan_report(slot: &mut Option<ScanReport>, report: ScanReport) {
    match slot {
        Some(acc) => {
            acc.folders_seen += report.folders_seen;
            acc.created += report.created;
            acc.updated += report.updated;
            acc.unchanged += report.unchanged;
            // 多个根时 root 字段只作展示，标出「不止一个」避免误读。
            if !acc.root.contains(" 等 ") {
                acc.root = format!("{} 等目录", acc.root);
            }
        }
        None => *slot = Some(report),
    }
}

/// 去掉 `canonicalize` 在 Windows 上附带的 verbatim 前缀（`\\?\`）。
///
/// 资源管理器不认 `\\?\D:\...` 形式，直接传过去 `/select` 会定位失败；
/// UNC 前缀 `\\?\UNC\server\share` 还原成 `\\server\share`。
fn explorer_visible_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        return PathBuf::from(format!("\\\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix("\\\\?\\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

/// 在系统默认文件管理器里选中 `target`。
///
/// Windows 优先走 Shell API `SHOpenFolderAndSelectItems`：由系统交给默认文件管理器处理，
/// 装了 Arke 等第三方文件管理器的机器也能正确接管；失败时回退 `explorer /select,"路径"`
/// （用 `raw_arg` 避免带空格路径被整段加引号）。
fn reveal_in_explorer(target: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        if shell_reveal(target) {
            return Ok(());
        }
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("explorer");
        command.raw_arg(format!("/select,\"{}\"", target.display()));
        command.spawn().map(|_| ())
    }
    #[cfg(not(windows))]
    {
        let mut command = std::process::Command::new("explorer");
        command.arg(target);
        command.spawn().map(|_| ())
    }
}

/// 通过 `SHOpenFolderAndSelectItems` 打开父目录并选中目标文件（Windows）。
#[cfg(windows)]
fn shell_reveal(target: &Path) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    type Pidl = *const c_void;
    #[link(name = "shell32")]
    extern "system" {
        fn SHOpenFolderAndSelectItems(
            pidl_folder: Pidl,
            cidl: u32,
            apidl: *const Pidl,
            dwflags: u32,
        ) -> i32;
        fn ILCreateFromPathW(pszpath: *const u16) -> *mut c_void;
        fn ILFree(pidl: Pidl);
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pvreserved: *mut c_void, dwcoinit: u32) -> i32;
        fn CoUninitialize();
    }

    let Some(parent) = target.parent() else {
        return false;
    };
    let parent_w: Vec<u16> = parent
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let target_w: Vec<u16> = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;
    const RPC_E_CHANGED_MODE: i32 = 0x8001_0106_u32 as i32;

    unsafe {
        let init = CoInitializeEx(
            std::ptr::null_mut(),
            COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
        );
        let should_uninit = init >= 0;
        if init < 0 && init != RPC_E_CHANGED_MODE {
            return false;
        }
        let parent_pidl = ILCreateFromPathW(parent_w.as_ptr());
        if parent_pidl.is_null() {
            if should_uninit {
                CoUninitialize();
            }
            return false;
        }
        let target_pidl = ILCreateFromPathW(target_w.as_ptr());
        let mut ok = false;
        if !target_pidl.is_null() {
            let apidl = [target_pidl as Pidl];
            let hr = SHOpenFolderAndSelectItems(parent_pidl as Pidl, 1, apidl.as_ptr(), 0);
            ok = hr >= 0;
            ILFree(target_pidl as Pidl);
        }
        ILFree(parent_pidl as Pidl);
        if should_uninit {
            CoUninitialize();
        }
        ok
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use player_adapter::{
        MpvEvent, MpvState, MpvStatus, PlaybackEndReason, PlayerState, Result as PlayerResult,
        TrackInfo, TrackKind, EMBEDDED_PID,
    };
    use std::fs;
    use std::time::Duration;

    fn temp_root(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hashita-services-{}-{}",
            name,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).expect("base");
        dir
    }

    /// 测试一律注入「不写系统回收站」的删除后端：
    /// `cargo test` 每跑一次都往 `$Recycle.Bin` 丢临时目录，会让回收站迅速膨胀。
    fn test_remover() -> Arc<dyn crate::delete::FolderRemover> {
        Arc::new(crate::delete::NoRecycleBin::default())
    }

    fn services(base: &Path) -> Services {
        Services::build_with_remover(
            &base.join("library.db"),
            Arc::new(InMemoryTokenStore::new()),
            None,
            test_remover(),
        )
        .expect("services")
    }

    fn services_with_client(base: &Path, client: Arc<OfflineClient>) -> Services {
        Services::build_with_remover(
            &base.join("library.db"),
            Arc::new(InMemoryTokenStore::new()),
            Some(client),
            test_remover(),
        )
        .expect("services")
    }

    fn anime_item(services: &Services, base: &Path) -> (PathBuf, String) {
        let anime = base.join("anime");
        let show = anime.join("[Group] Test Show");
        fs::create_dir_all(&show).expect("show");
        fs::write(show.join("Test Show - 01.mkv"), b"x").expect("file");
        fs::write(show.join("Test Show - 02.mkv"), b"x").expect("file");

        services
            .save_settings(&SettingsInput {
                anime_root: Some(anime.to_string_lossy().into()),
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect("save");
        services.scan().expect("scan");
        let id = services.list_items(None).expect("list")[0].id.clone();
        (show, id)
    }

    #[test]
    fn nsfw_items_lists_all_states_and_allows_manual_override() {
        let base = temp_root("nsfw-items");
        let services = services(&base);
        let (_, id) = anime_item(&services, &base);

        let initial = services.nsfw_items().expect("items");
        assert_eq!(initial.len(), 1);
        assert_eq!(initial[0].nsfw, NsfwState::Unknown);

        services
            .set_item_nsfw(&id, NsfwState::Adult)
            .expect("adult");
        assert_eq!(
            services.nsfw_items().expect("items")[0].nsfw,
            NsfwState::Adult
        );

        // 已判定（自动或人工）的条目仍可被改回正常或恢复自动判定。
        services.set_item_nsfw(&id, NsfwState::Safe).expect("safe");
        assert_eq!(
            services.nsfw_items().expect("items")[0].nsfw,
            NsfwState::Safe
        );

        services
            .set_item_nsfw(&id, NsfwState::Unknown)
            .expect("auto");
        assert_eq!(
            services.nsfw_items().expect("items")[0].nsfw,
            NsfwState::Unknown
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn category_candidates_exclude_direct_members() {
        let base = temp_root("cat-candidates");
        let services = services(&base);
        let anime = base.join("anime");
        for name in ["[Group] Show A", "[Group] Show B"] {
            let dir = anime.join(name);
            fs::create_dir_all(&dir).expect("dir");
            fs::write(dir.join(format!("{name} - 01.mkv")), b"x").expect("file");
        }
        services
            .save_settings(&SettingsInput {
                anime_root: Some(anime.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");
        services.scan().expect("scan");

        let all = services.list_category_candidates(None).expect("all");
        assert_eq!(all.len(), 2);
        let category = services.create_category("10月新番", None).expect("create")[0]
            .id
            .clone();
        let target = all[0].id.clone();
        services
            .assign_items(&category, std::slice::from_ref(&target))
            .expect("assign");

        // 候选按「当前分类直属成员」排除；根层仍是全部条目。
        let rest = services
            .list_category_candidates(Some(&category))
            .expect("rest");
        assert_eq!(rest.len(), 1);
        assert_ne!(rest[0].id, target);
        assert_eq!(
            services.list_category_candidates(None).expect("all").len(),
            2
        );

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn uncategorized_items_exclude_assigned_ones() {
        let base = temp_root("uncategorized");
        let services = services(&base);
        let anime = base.join("anime");
        for name in ["[Group] Show A", "[Group] Show B"] {
            let dir = anime.join(name);
            fs::create_dir_all(&dir).expect("dir");
            fs::write(dir.join(format!("{name} - 01.mkv")), b"x").expect("file");
        }
        services
            .save_settings(&SettingsInput {
                anime_root: Some(anime.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");
        services.scan().expect("scan");

        let category = services.create_category("10月新番", None).expect("create")[0]
            .id
            .clone();
        let all = services.list_uncategorized_items().expect("uncategorized");
        assert_eq!(all.len(), 2, "扫描后未归类的条目都应在列表里");

        services
            .assign_items(&category, std::slice::from_ref(&all[0].id))
            .expect("assign");
        let rest = services.list_uncategorized_items().expect("uncategorized");
        assert_eq!(rest.len(), 1);
        assert_ne!(rest[0].id, all[0].id);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn data_dirs_follow_the_data_root() {
        let base = temp_root("data-layout");
        let cache = temp_root("data-layout-cache");
        let services =
            Services::new_with_cache_root(&base.join("library.db"), &cache).expect("services");

        let folders = services.app_folders().expect("folders");
        let path_of = |key: &str| {
            PathBuf::from(
                &folders
                    .iter()
                    .find(|row| row.key == key)
                    .unwrap_or_else(|| panic!("缺少目录 {key}"))
                    .path,
            )
        };
        // 数据：库、插件、封面都跟 db 父目录走。
        assert_eq!(path_of("plugins"), base.join("plugins"));
        assert_eq!(path_of("covers"), base.join("category-covers"));
        // 缓存：日志与默认元数据目录跟 cache_root 走。
        assert_eq!(path_of("logs"), cache.join("logs"));
        assert_eq!(
            PathBuf::from(
                services
                    .get_settings()
                    .expect("settings")
                    .default_metadata_cache_dir
            ),
            cache.join("metadata")
        );

        fs::remove_dir_all(base).ok();
        fs::remove_dir_all(cache).ok();
    }

    #[test]
    fn import_targets_lists_roots_and_honours_selected_root() {
        let base = temp_root("import-targets");
        let first = base.join("anime-a");
        let second = base.join("anime-b");
        fs::create_dir_all(&first).expect("first");
        fs::create_dir_all(&second).expect("second");
        let services = services(&base);
        services
            .save_settings(&SettingsInput {
                resource_roots: Some(vec![
                    ResourceRoot {
                        path: first.clone(),
                        kind: ItemKind::Anime,
                    },
                    ResourceRoot {
                        path: second.clone(),
                        kind: ItemKind::Anime,
                    },
                ]),
                ..Default::default()
            })
            .expect("roots");

        let source = base.join("incoming");
        fs::create_dir_all(&source).expect("source");
        fs::write(source.join("Show - 01.mkv"), b"x").expect("seed");

        let targets = services
            .import_targets(&[source.to_string_lossy().to_string()])
            .expect("targets");
        assert_eq!(targets.kind.as_deref(), Some("anime"));
        assert_eq!(targets.roots.len(), 2);

        // 指定第二个根：搬运结果必须落在那里，而不是默认的第一个。
        let report = services
            .import_drop(
                &[source.to_string_lossy().to_string()],
                Some(&second.to_string_lossy()),
            )
            .expect("drop");
        assert_eq!(report.imported.len(), 1);
        assert!(second.join("incoming").join("Show - 01.mkv").exists());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn detects_and_imports_directory_categories() {
        let base = temp_root("cat-import");
        let root = base.join("anime");
        let season = root.join("10月新番");
        let romance = season.join("恋爱");
        let series = romance.join("A");
        fs::create_dir_all(&series).expect("dirs");
        fs::write(series.join("A - 01.mkv"), b"x").expect("seed");
        let services = services(&base);
        services
            .save_settings(&SettingsInput {
                resource_roots: Some(vec![ResourceRoot {
                    path: root.clone(),
                    kind: ItemKind::Anime,
                }]),
                ..Default::default()
            })
            .expect("roots");

        let tree = services.detect_category_dirs().expect("detect");
        assert_eq!(tree.len(), 1);
        // 根目录本身是一级分类。
        assert_eq!(tree[0].node.depth, 1);
        assert_eq!(tree[0].node.name, "anime");
        let top = &tree[0].node.children[0];
        assert_eq!(top.name, "10月新番");
        assert_eq!(top.depth, 2);
        assert!(top.suggested, "季度目录应被标记为推荐");
        assert_eq!(top.children.len(), 1);
        assert_eq!(top.children[0].name, "恋爱");
        // 条目目录（A）没有直接媒体以外的子目录，不应再出现在候选里。
        assert!(top.children[0].children.iter().all(|node| node.name != "A"));

        let items = vec![
            CategoryImportItemDto {
                path: top.path.clone(),
                name: top.name.clone(),
                parent_path: None,
            },
            CategoryImportItemDto {
                path: top.children[0].path.clone(),
                name: top.children[0].name.clone(),
                parent_path: Some(top.path.clone()),
            },
        ];
        let result = services.import_category_dirs(&items).expect("import");
        assert_eq!(result.categories, 2);

        let categories = services.list_categories().expect("categories");
        let parent = categories
            .iter()
            .find(|category| category.name == "10月新番")
            .expect("parent");
        let child = categories
            .iter()
            .find(|category| category.name == "恋爱")
            .expect("child");
        assert_eq!(child.parent_id.as_deref(), Some(parent.id.as_str()));

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn category_detection_marks_depth_limit_as_truncated() {
        let base = temp_root("cat-depth");
        let root = base.join("anime");
        // 根下连续 10 层目录，最后放一个视频：第 8 层应标记 truncated（第 9 层及更深不再展开）。
        let mut dir = root.clone();
        for level in 1..=10 {
            dir = dir.join(format!("L{level}"));
        }
        fs::create_dir_all(&dir).expect("dirs");
        fs::write(dir.join("ep.mkv"), b"x").expect("seed");
        let services = services(&base);
        services
            .save_settings(&SettingsInput {
                resource_roots: Some(vec![ResourceRoot {
                    path: root,
                    kind: ItemKind::Anime,
                }]),
                ..Default::default()
            })
            .expect("roots");

        let tree = services.detect_category_dirs().expect("detect");
        // 根目录是第 1 层，向下最多展开到第 8 层（2026-12-17 由 5 放宽到 8）。
        let mut node = &tree[0].node;
        let mut depth = 1;
        while let Some(child) = node.children.first() {
            node = child;
            depth += 1;
        }
        assert_eq!(depth, 8, "候选树最多展开到第 8 层");
        assert!(node.truncated, "第 8 层还有子目录，应标记截断");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn cleanup_orphan_progress_keeps_existing_episodes() {
        let base = temp_root("orphan-progress");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);
        services.set_progress(&id, 1, 300).expect("ep1");
        // 第 5 集在磁盘上不存在（模拟补集 / 换组后集号漂移）。
        services.set_progress(&id, 5, 300).expect("ep5");

        let removed = services.cleanup_orphan_progress().expect("cleanup");
        assert_eq!(removed, 1);
        let left: Vec<u32> = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .map(|row| row.episode)
            .collect();
        assert_eq!(left, vec![1]);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn nsfw_judgement_prefers_flag_then_tags() {
        let flagged = serde_json::json!({ "nsfw": true, "tags": [] });
        assert_eq!(nsfw_from_subject_json(&flagged), NsfwState::Adult);

        // Bangumi 漏标 nsfw 时靠标签兜底（galgame 常见）。
        let tagged = serde_json::json!({
            "nsfw": false,
            "tags": [{ "name": "R18" }, { "name": "Galgame" }]
        });
        assert_eq!(nsfw_from_subject_json(&tagged), NsfwState::Adult);

        let plain = serde_json::json!({ "nsfw": false, "tags": [{ "name": "TV" }] });
        assert_eq!(nsfw_from_subject_json(&plain), NsfwState::Safe);

        // 没有 tags 字段也不能判成成人。
        let bare = serde_json::json!({ "nsfw": false });
        assert_eq!(nsfw_from_subject_json(&bare), NsfwState::Safe);
    }

    #[test]
    fn clear_items_removes_records_but_keeps_files() {
        let base = temp_root("clear-items");
        let services = services(&base);
        let (show, _id) = anime_item(&services, &base);
        assert_eq!(services.list_items(None).expect("list").len(), 1);

        let removed = services.clear_items(None).expect("clear");
        assert_eq!(removed, 1);
        assert!(services.list_items(None).expect("list").is_empty());

        // 这个操作的承诺是「只删记录」：磁盘文件一个都不能少。
        assert!(
            show.join("Test Show - 01.mkv").is_file(),
            "清空条目不得删除磁盘文件"
        );
        assert!(show.join("Test Show - 02.mkv").is_file());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn end_to_end_scan_bind_and_read() {
        let base = temp_root("e2e");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);

        let items = services.list_items(None).expect("list");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "Test Show");
        assert_eq!(items[0].media.file_count, 2);
        assert_eq!(items[0].media.episode_hint.as_deref(), Some("E01–E02"));

        let bound = services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        assert_eq!(bound.bangumi_subject_id, Some(400602));

        let detail = services.get_item(&id).expect("detail");
        assert_eq!(detail.files.len(), 2);
        assert_eq!(detail.files[0].episode, Some(1));

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn invalid_subject_id_is_rejected() {
        let base = temp_root("subject");
        let services = services(&base);
        let err = services
            .bind_bangumi_subject("any", Some(0))
            .expect_err("应当拒绝");
        assert_eq!(err.code(), "validation_error");
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn scan_without_roots_reports_hint_instead_of_failing() {
        let base = temp_root("noroots");
        let services = services(&base);
        let summary = services.scan().expect("scan");
        // 多根模型下没有配置时只提示一次（不再分别提示动画 / 游戏）。
        assert_eq!(summary.messages.len(), 1);
        assert!(summary.messages[0].contains("资源目录"));
        assert_eq!(summary.total_created, 0);
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn play_rejects_unknown_file() {
        let base = temp_root("nofile");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);

        let err = services
            .play_episode(&id, "missing.mkv")
            .expect_err("文件不存在");
        assert_eq!(err.code(), "item_not_found");
        fs::remove_dir_all(base).ok();
    }

    #[cfg(windows)]
    #[test]
    fn play_starts_session_and_manual_correction_updates_progress() {
        let base = temp_root("play");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);
        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: Some("C:\\Windows\\System32\\where.exe".into()),
                ..Default::default()
            })
            .expect("player");

        let session = services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        assert_eq!(session.episode, 1);
        assert!(session.pid > 0);
        assert_eq!(services.active_sessions().expect("active").len(), 1);

        let progress = services.list_progress(&id).expect("progress");
        assert_eq!(progress.len(), 1);
        assert_eq!(progress[0].watched_seconds, 0);

        let corrected = services.set_progress(&id, 1, 600).expect("correct");
        assert_eq!(corrected.watched_seconds, 600);
        assert_eq!(
            services.list_progress(&id).expect("progress")[0].watched_seconds,
            600
        );

        // 让短命进程退出，确认会话被收尾。
        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(100));
            services.tick().expect("tick");
            if services.active_sessions().expect("active").is_empty() {
                break;
            }
        }
        assert!(services.active_sessions().expect("active").is_empty());

        fs::remove_dir_all(base).ok();
    }

    /// 已有进度时播放应带续播起点，播放中校正也不能被会话收尾覆盖。
    #[cfg(windows)]
    #[test]
    fn play_resumes_from_progress_and_keeps_manual_correction() {
        let base = temp_root("resume");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);
        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: Some("C:\\Windows\\System32\\where.exe".into()),
                player_args: Some("\"{file}\" /seek={seconds}".into()),
                playback_mode: None,
                plugins_dir: None,
                close_to_tray: true,
                hide_nsfw: true,
            })
            .expect("player");

        services.set_progress(&id, 1, 600).expect("seed");
        let session = services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        assert_eq!(session.start_seconds, 600, "应从已有进度续播");

        // 播放中再校正一次，收尾时不能被写回起点。
        services.set_progress(&id, 1, 900).expect("correct");

        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(100));
            services.tick().expect("tick");
            if services.active_sessions().expect("active").is_empty() {
                break;
            }
        }
        let row = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert!(
            row.watched_seconds >= 900,
            "收尾后进度不应低于手动校正值：{row:?}"
        );

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn set_progress_rejects_zero_episode() {
        let base = temp_root("episode");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);
        let err = services.set_progress(&id, 0, 10).expect_err("集号非法");
        assert_eq!(err.code(), "validation_error");
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn game_binding_is_required_before_start() {
        let base = temp_root("gamebind");
        let services = services(&base);
        let games = base.join("games");
        let game_dir = games.join("Test Game");
        fs::create_dir_all(&game_dir).expect("game");
        fs::write(game_dir.join("game.exe"), b"x").expect("exe");

        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: Some(games.to_string_lossy().into()),
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect("save");
        services.scan().expect("scan");
        let id = services.list_items(Some(ItemKind::Game)).expect("list")[0]
            .id
            .clone();

        let status = services.game_status(&id).expect("status");
        assert!(status.binding.is_none());
        assert_eq!(
            services.start_game(&id).expect_err("未绑定").code(),
            "binding_missing"
        );

        let bound = services
            .set_game_binding(&id, &game_dir.join("game.exe").to_string_lossy())
            .expect("bind");
        let binding = bound.binding.expect("binding");
        assert_eq!(binding.exe_path, "game.exe");
        assert!(binding.exe_exists);

        fs::remove_dir_all(base).ok();
    }

    #[cfg(windows)]
    #[test]
    fn start_and_stop_tracking_of_real_process() {
        let base = temp_root("run");
        let services = services(&base);
        let games = base.join("games");
        let game_dir = games.join("Test Game");
        fs::create_dir_all(&game_dir).expect("game");

        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: Some(games.to_string_lossy().into()),
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect("save");
        // 用 where.exe 当作游戏本体：接收任意参数后立即退出。
        fs::copy(
            "C:\\Windows\\System32\\where.exe",
            game_dir.join("game.exe"),
        )
        .expect("copy exe");
        services.scan().expect("scan");
        let id = services.list_items(Some(ItemKind::Game)).expect("list")[0]
            .id
            .clone();
        services
            .set_game_binding(&id, &game_dir.join("game.exe").to_string_lossy())
            .expect("bind");

        let running = services.start_game(&id).expect("start");
        assert!(running.pid > 0);
        assert_eq!(services.running_games().expect("running").len(), 1);
        assert_eq!(
            services.game_status(&id).expect("status").running_pid,
            Some(running.pid)
        );

        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(100));
            services.tick().expect("tick");
            if services.running_games().expect("running").is_empty() {
                break;
            }
        }
        assert!(
            services.running_games().expect("running").is_empty(),
            "进程退出后应变为未运行"
        );
        assert_eq!(services.game_status(&id).expect("status").running_pid, None);

        fs::remove_dir_all(base).ok();
    }

    /// 组合根必须把 launcher 的事件原样送上主干道，前端才能靠事件刷新状态。
    #[cfg(windows)]
    #[test]
    fn launcher_events_reach_the_bus() {
        let base = temp_root("events");
        let services = services(&base);
        let games = base.join("games");
        let game_dir = games.join("Test Game");
        fs::create_dir_all(&game_dir).expect("game");
        fs::copy(
            "C:\\Windows\\System32\\where.exe",
            game_dir.join("game.exe"),
        )
        .expect("copy exe");

        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: Some(games.to_string_lossy().into()),
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect("save");
        services.scan().expect("scan");
        let id = services.list_items(Some(ItemKind::Game)).expect("list")[0]
            .id
            .clone();
        services
            .set_game_binding(&id, &game_dir.join("game.exe").to_string_lossy())
            .expect("bind");

        let mut receiver = services.bus().subscribe();
        services.start_game(&id).expect("start");

        let envelope = receiver
            .try_recv()
            .expect("启动事件")
            .to_envelope()
            .expect("信封");
        assert_eq!(envelope.topic, "launcher:game:started");
        assert_eq!(envelope.payload["itemId"], id);
        assert!(envelope.payload["pid"].as_u64().unwrap_or_default() > 0);

        let mut exited = false;
        for _ in 0..50 {
            std::thread::sleep(Duration::from_millis(100));
            services.tick().expect("tick");
            while let Ok(event) = receiver.try_recv() {
                if event.topic() == "launcher:game:exited" {
                    exited = true;
                }
            }
            if exited {
                break;
            }
        }
        assert!(exited, "进程退出后应发布 launcher:game:exited");

        fs::remove_dir_all(base).ok();
    }

    // ---- M3 同步 ----

    use bangumi_sync::{CloudCollection, CloudEpisodeProgress, OfflineClient, SubjectSearchHit};

    #[tokio::test]
    async fn set_collection_enqueues_and_push_drains() {
        let base = temp_root("sync-push");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client.clone());
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");

        let dto = services.set_collection(&id, Some(3), Some(8)).expect("set");
        assert_eq!(dto.collection_status, Some(3));
        assert_eq!(dto.rating, Some(8));

        let queue = services.list_sync_queue().expect("queue");
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].op, "collection");
        assert_eq!(queue[0].item_title.as_deref(), Some("Test Show"));

        let report = services.push_pending(10).await.expect("push");
        assert_eq!(report.succeeded, 1);
        assert_eq!(client.pushed().len(), 1);
        assert_eq!(services.list_sync_queue().expect("queue")[0].status, "done");

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn set_collection_without_binding_does_not_enqueue() {
        let base = temp_root("sync-unbound");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);

        services.set_collection(&id, Some(2), None).expect("set");
        assert!(services.list_sync_queue().expect("queue").is_empty());

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn set_collection_rejects_out_of_range() {
        let base = temp_root("sync-range");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);
        assert_eq!(
            services
                .set_collection(&id, Some(9), None)
                .expect_err("状态越界")
                .code(),
            "validation_error"
        );
        assert_eq!(
            services
                .set_collection(&id, None, Some(11))
                .expect_err("评分越界")
                .code(),
            "validation_error"
        );
        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn manual_progress_enqueues_when_bound() {
        let base = temp_root("sync-progress");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);

        // 未绑定：没有云端条目可写，不入队。
        services.set_progress(&id, 1, 600).expect("progress");
        assert!(services.list_sync_queue().expect("queue").is_empty());

        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services.set_progress(&id, 2, 600).expect("progress");
        let queue = services.list_sync_queue().expect("queue");
        assert_eq!(queue.len(), 1, "手动校正应入队");
        assert_eq!(queue[0].op, "progress");
        assert_eq!(queue[0].item_id.as_deref(), Some(id.as_str()));

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn special_episodes_are_not_enqueued() {
        let base = temp_root("sync-special");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client);
        let (show, id) = anime_item(&services, &base);
        // 附属目录里的 01 与正片撞号，扫描时被顺延成第 3 集。
        let sps = show.join("SPs");
        fs::create_dir_all(&sps).expect("sps");
        fs::write(sps.join("Test Show 01.mkv"), b"x").expect("sp file");

        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services
            .set_progress(&id, 3, 600)
            .expect("special progress");
        assert!(
            services.list_sync_queue().expect("queue").is_empty(),
            "附属内容在云端没有对应剧集，不得入队"
        );

        services.set_progress(&id, 1, 600).expect("progress");
        assert_eq!(
            services.list_sync_queue().expect("queue").len(),
            1,
            "正片进度仍要入队"
        );

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn discard_sync_entry_removes_pending_item() {
        let base = temp_root("discard-entry");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services.set_progress(&id, 1, 300).expect("progress");

        let queue = services.list_sync_queue().expect("queue");
        assert_eq!(queue.len(), 1);
        services.discard_sync_entry(&queue[0].id).expect("discard");
        assert!(services.list_sync_queue().expect("queue").is_empty());

        // 不存在的记录要给出可读的校验错误。
        let err = services.discard_sync_entry("missing").expect_err("应拒绝");
        assert_eq!(err.code(), "validation_error");

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn session_finished_enqueues_progress() {
        let base = temp_root("sync-session");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");

        // 0 秒表示没看成，不应产生推送。
        services
            .enqueue_session_progress(&id, 3, 0)
            .expect("zero session");
        assert!(services.list_sync_queue().expect("queue").is_empty());

        services
            .enqueue_session_progress(&id, 3, 720)
            .expect("session");
        let queue = services.list_sync_queue().expect("queue");
        assert_eq!(queue.len(), 1);
        assert_eq!(queue[0].op, "progress");

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn pull_imports_watched_episodes_and_ignores_cloud_unmarked() {
        let base = temp_root("sync-pull-progress");
        let client = Arc::new(
            OfflineClient::new(true)
                .with_cloud_collection(CloudCollection {
                    subject_id: 400602,
                    collection_status: None,
                    rating: None,
                    updated_at: None,
                })
                .with_cloud_progress(
                    400602,
                    vec![
                        // 云端「看过」而本地没有：直接导入（1 秒占位）。
                        CloudEpisodeProgress {
                            subject_id: 400602,
                            episode: 2,
                            watched_seconds: 1,
                            updated_at: None,
                        },
                        // 云端 `type=0` 只是「没标过」：本地看过不该报冲突，也不导入 0 秒行。
                        CloudEpisodeProgress {
                            subject_id: 400602,
                            episode: 1,
                            watched_seconds: 0,
                            updated_at: None,
                        },
                    ],
                ),
        );
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services.set_progress(&id, 1, 300).expect("progress");

        let report = services.pull_all().await.expect("pull");
        assert_eq!(report.imported_progress, 1, "只导入云端看过的集");
        assert_eq!(report.conflicts, 0, "云端没标过不等于明确未看");

        let rows = services.list_progress(&id).expect("progress");
        assert!(rows.iter().any(|row| row.episode == 2));
        assert!(
            services.list_conflicts().expect("conflicts").is_empty(),
            "本地看过 / 云端没标不应产生冲突"
        );

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn pull_all_imports_cloud_collection() {
        let base = temp_root("sync-pull");
        let client = Arc::new(
            OfflineClient::new(true).with_cloud_collection(CloudCollection {
                subject_id: 400602,
                collection_status: Some(3),
                rating: Some(8),
                updated_at: Some("2026-10-29T09:00:00Z".into()),
            }),
        );
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");

        let report = services.pull_all().await.expect("pull");
        assert_eq!(report.scanned_items, 1);
        assert_eq!(report.imported_collection, 1);
        assert_eq!(report.conflicts, 0);
        assert!(services.list_conflicts().expect("conflicts").is_empty());

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn pull_all_detects_and_resolves_conflict() {
        let base = temp_root("sync-conflict");
        let client = Arc::new(
            OfflineClient::new(true).with_cloud_collection(CloudCollection {
                subject_id: 400602,
                collection_status: Some(3),
                rating: None,
                updated_at: Some("2026-10-29T09:00:00Z".into()),
            }),
        );
        let services = services_with_client(&base, client.clone());
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services.set_collection(&id, Some(2), None).expect("local");

        let report = services.pull_all().await.expect("pull");
        assert_eq!(report.conflicts, 1);
        let conflicts = services.list_conflicts().expect("conflicts");
        assert_eq!(conflicts.len(), 1);
        assert_eq!(conflicts[0].field, "collection_status");

        let ids = vec![conflicts[0].id.clone()];
        let resolved = services.resolve_conflicts(&ids, "cloud").expect("resolve");
        assert_eq!(resolved.resolved, 1);
        assert!(services.list_conflicts().expect("conflicts").is_empty());

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn cache_metadata_writes_into_configured_dir() {
        let base = temp_root("sync-meta");
        let cache_dir = base.join("meta-cache");
        let client = Arc::new(OfflineClient::new(true).with_subject_metadata(
            400602,
            serde_json::json!({ "id": 400602, "name": "テスト" }),
        ));
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: Some(cache_dir.to_string_lossy().into()),
                player_path: None,
                ..Default::default()
            })
            .expect("settings");
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");

        let dto = services.cache_metadata(&id).await.expect("cache");
        assert_eq!(dto.subject_id, 400602);
        assert!(PathBuf::from(&dto.cached_path).is_file());
        assert!(dto.cached_path.contains("400602"));

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn sync_stats_reports_authorization_and_counts() {
        let base = temp_root("sync-stats");
        let client = Arc::new(OfflineClient::new(false));
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services.set_collection(&id, Some(2), None).expect("set");

        let stats = services.sync_stats().expect("stats");
        assert!(!stats.authorized);
        assert_eq!(stats.pending, 1);

        // 未授权时推送应报错。
        assert_eq!(
            services.push_pending(10).await.expect_err("未授权").code(),
            "sync_not_authorized"
        );

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn auto_match_binds_caches_and_pulls() {
        let base = temp_root("auto-match");
        let meta_dir = base.join("meta");
        let client = Arc::new(
            OfflineClient::new(true)
                .with_search_hits(vec![SubjectSearchHit {
                    id: 400602,
                    name: "Test Show".into(),
                    name_cn: Some("测试番".into()),
                    score: None,
                    nsfw: false,
                }])
                .with_cloud_collection(CloudCollection {
                    subject_id: 400602,
                    collection_status: Some(3),
                    rating: Some(8),
                    updated_at: Some("2026-10-29T09:00:00Z".into()),
                })
                .with_subject_metadata(
                    400602,
                    serde_json::json!({"id": 400602, "name": "Test Show"}),
                ),
        );
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .save_settings(&SettingsInput {
                anime_root: None,
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: Some(meta_dir.to_string_lossy().into()),
                player_path: None,
                ..Default::default()
            })
            .expect("settings");

        let report = services.auto_match_and_pull().await.expect("auto match");
        assert_eq!(report.unbound_scanned, 1);
        assert_eq!(report.bound, 1);
        assert_eq!(report.metadata_cached, 1);
        assert_eq!(report.pulled, 1);

        let detail = services.get_item(&id).expect("detail");
        assert_eq!(detail.item.bangumi_subject_id, Some(400602));
        assert!(meta_dir.join("400602").join("subject.json").is_file());

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn auto_match_leaves_unmatched_items_unbound() {
        let base = temp_root("auto-none");
        let client = Arc::new(
            OfflineClient::new(true).with_search_hits(vec![SubjectSearchHit {
                id: 1,
                name: "完全不相干".into(),
                name_cn: Some("毫不相干".into()),
                score: None,
                nsfw: false,
            }]),
        );
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);

        let report = services.auto_match_and_pull().await.expect("auto match");
        assert_eq!(report.unbound_scanned, 1);
        assert_eq!(report.bound, 0);

        let detail = services.get_item(&id).expect("detail");
        assert_eq!(detail.item.bangumi_subject_id, None);

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn search_bangumi_returns_hits() {
        let base = temp_root("search-hits");
        let client = Arc::new(
            OfflineClient::new(true).with_search_hits(vec![SubjectSearchHit {
                id: 42,
                name: "White Album 2".into(),
                name_cn: Some("白色相簿2".into()),
                score: Some(8.1),
                nsfw: false,
            }]),
        );
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);

        let hits = services.search_bangumi(&id, None).await.expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, 42);
        assert_eq!(hits[0].name_cn.as_deref(), Some("白色相簿2"));

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn refresh_item_pulls_and_caches() {
        let base = temp_root("refresh-item");
        let meta_dir = base.join("meta");
        let client = Arc::new(
            OfflineClient::new(true)
                .with_cloud_collection(CloudCollection {
                    subject_id: 400602,
                    collection_status: Some(2),
                    rating: Some(9),
                    updated_at: None,
                })
                .with_subject_metadata(400602, serde_json::json!({ "id": 400602 })),
        );
        let services = services_with_client(&base, client);
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        services
            .save_settings(&SettingsInput {
                metadata_cache_dir: Some(meta_dir.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("settings");

        services.refresh_item(&id).await.expect("refresh");

        let stored = services.get_item(&id).expect("detail");
        assert_eq!(stored.item.collection_status, Some(2));
        assert_eq!(stored.item.rating, Some(9));
        assert!(meta_dir.join("400602").join("subject.json").is_file());

        fs::remove_dir_all(base).ok();
    }

    #[tokio::test]
    async fn bangumi_config_and_status_flow() {
        let base = temp_root("bangumi-status");
        let client = Arc::new(OfflineClient::new(true));
        let services = services_with_client(&base, client);

        let status = services.bangumi_status().expect("status");
        assert!(!status.authorized);
        // 内置应用：未做任何配置也已有可用凭据。
        assert!(status.has_credentials);

        let saved_input = BangumiConfigInput {
            client_id: "bgmabc".into(),
            client_secret: "s".into(),
            redirect_uri: "http://127.0.0.1:27432/callback".into(),
            proxy: String::new(),
        };

        if status.using_builtin_app {
            // 内置时凭据不回传前端，且拒绝覆盖写入。
            assert!(status.client_id.is_none());
            assert!(status.redirect_uri.is_none());
            assert_eq!(
                services
                    .save_bangumi_config(&saved_input)
                    .expect_err("内置应用不允许改凭据")
                    .code(),
                "validation_error"
            );

            let dto = services.get_settings().expect("settings");
            assert!(dto.bangumi_builtin);
            assert!(dto.bangumi_client_id.is_none());
            assert!(dto.bangumi_redirect_uri.is_none());
            assert!(dto.bangumi_has_secret);
        } else {
            let saved = services.save_bangumi_config(&saved_input).expect("save");
            assert!(saved.has_credentials);
            assert_eq!(saved.client_id.as_deref(), Some("bgmabc"));
            assert_eq!(
                saved.redirect_uri.as_deref(),
                Some("http://127.0.0.1:27432/callback")
            );

            // 设置 DTO 只暴露「是否已保存 secret」，不回传明文。
            let dto = services.get_settings().expect("settings");
            assert!(!dto.bangumi_builtin);
            assert!(dto.bangumi_has_secret);
            assert_eq!(dto.bangumi_client_id.as_deref(), Some("bgmabc"));
        }

        assert_eq!(
            services
                .get_settings()
                .expect("settings")
                .bangumi_default_redirect_uri,
            "http://127.0.0.1:27432/callback"
        );

        let logged_out = services.bangumi_logout().expect("logout");
        assert!(!logged_out.authorized);

        fs::remove_dir_all(base).ok();
    }

    fn write_ui_plugin_with(
        root: &Path,
        dir_name: &str,
        id: &str,
        permissions: &[&str],
    ) -> std::path::PathBuf {
        let dir = root.join(dir_name);
        std::fs::create_dir_all(&dir).expect("plugin dir");
        let manifest = serde_json::json!({
            "id": id,
            "name": "示例面板",
            "version": "0.1.0",
            "kind": "ui",
            "apiVersion": "1",
            "entry": "main.js",
            "capabilities": [],
            "permissions": permissions,
            "mount": "library.item.detail.panel"
        });
        std::fs::write(dir.join("manifest.json"), manifest.to_string()).expect("manifest");
        std::fs::write(dir.join("main.js"), b"export default { mount() {} };").expect("entry");
        dir
    }

    fn write_ui_plugin(root: &Path, dir_name: &str) -> (std::path::PathBuf, String) {
        let dir = write_ui_plugin_with(root, dir_name, "com.example.panel", &["read:library"]);
        (dir, "com.example.panel".to_owned())
    }

    #[test]
    fn plugin_discovered_registered_enabled_and_uninstalled() {
        let base = temp_root("plugins-flow");
        // 插件放在 <app data>/plugins 下，Services::new 时会自动登记（默认禁用）。
        let plugin_root = base.join("plugins");
        std::fs::create_dir_all(&plugin_root).expect("root");
        write_ui_plugin(&plugin_root, "panel");

        let services = services(&base);
        let overview = services.plugin_overview().expect("overview");
        assert_eq!(overview.plugins.len(), 1);
        let plugin = &overview.plugins[0];
        assert_eq!(plugin.id, "com.example.panel");
        assert!(plugin.installed);
        assert!(!plugin.enabled);
        assert_eq!(plugin.kind, "ui");
        assert_eq!(plugin.permissions, vec!["read:library".to_owned()]);

        let enabled = services
            .plugin_set_enabled("com.example.panel", true)
            .expect("enable");
        assert!(enabled.plugins[0].enabled);

        // 卸载只移除注册表记录，文件仍在 → 重新以「未安装」出现。
        let after = services
            .plugin_uninstall("com.example.panel")
            .expect("uninstall");
        assert_eq!(after.plugins.len(), 1);
        assert!(!after.plugins[0].installed);
        assert!(!after.plugins[0].enabled);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_install_rejects_invalid_manifest() {
        let base = temp_root("plugins-invalid");
        let dir = base.join("broken");
        std::fs::create_dir_all(&dir).expect("dir");
        std::fs::write(
            dir.join("manifest.json"),
            serde_json::json!({
                "id": "com.example.bad",
                "name": "坏插件",
                "version": "0.1.0",
                "kind": "ui",
                "apiVersion": "9",
                "entry": "main.js"
            })
            .to_string(),
        )
        .expect("manifest");
        std::fs::write(dir.join("main.js"), b"x").expect("entry");

        let services = services(&base);
        let err = services
            .plugin_install(dir.to_str().expect("path"))
            .expect_err("应拒绝");
        assert_eq!(err.code(), "plugin_error");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_root_follows_setting() {
        let base = temp_root("plugin-root-setting");
        let custom = base.join("custom-plugins");
        let services = services(&base);
        services
            .save_settings(&SettingsInput {
                plugins_dir: Some(custom.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");

        let overview = services.plugin_overview().expect("overview");
        assert_eq!(overview.root, custom.to_string_lossy());
        assert!(custom.is_dir());

        services
            .save_settings(&SettingsInput {
                plugins_dir: Some(String::new()),
                ..Default::default()
            })
            .expect("clear");
        let restored = services.plugin_overview().expect("overview");
        assert!(restored.root.ends_with("plugins"));

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_ui_entry_requires_enabled_ui() {
        let base = temp_root("plugin-entry");
        let root = base.join("plugins");
        std::fs::create_dir_all(&root).expect("root");
        write_ui_plugin(&root, "panel");

        let services = services(&base);
        let err = services
            .plugin_ui_entry("com.example.panel")
            .expect_err("未启用应拒绝");
        assert_eq!(err.code(), "validation_error");

        services
            .plugin_set_enabled("com.example.panel", true)
            .expect("enable");
        let entry = services
            .plugin_ui_entry("com.example.panel")
            .expect("entry");
        assert_eq!(entry.mount, "library.item.detail.panel");
        assert!(entry.source.contains("export default"));
        assert_eq!(entry.api_version, "1");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_permissions_are_enforced() {
        let base = temp_root("plugin-perm");
        let root = base.join("plugins");
        std::fs::create_dir_all(&root).expect("root");
        write_ui_plugin_with(&root, "noperm", "com.example.noperm", &[]);

        let services = services(&base);
        services
            .plugin_set_enabled("com.example.noperm", true)
            .expect("enable");

        let err = services
            .plugin_read_items("com.example.noperm")
            .expect_err("缺 read:library 应拒绝");
        assert!(err.to_string().contains("read:library"));

        let err = services
            .plugin_emit("com.example.noperm", "hello", serde_json::Value::Null)
            .expect_err("缺 emit:events 应拒绝");
        assert!(err.to_string().contains("emit:events"));

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_emit_publishes_to_bus() {
        let base = temp_root("plugin-emit");
        let root = base.join("plugins");
        std::fs::create_dir_all(&root).expect("root");
        write_ui_plugin_with(&root, "emitter", "com.example.emitter", &["emit:events"]);

        let services = services(&base);
        services
            .plugin_set_enabled("com.example.emitter", true)
            .expect("enable");
        let mut receiver = services.bus().subscribe();

        services
            .plugin_emit(
                "com.example.emitter",
                "hello",
                serde_json::json!({ "x": 1 }),
            )
            .expect("emit");

        let event = receiver.try_recv().expect("应收到事件");
        assert_eq!(event.topic(), "plugin:event:emitted");
        let envelope = event.to_envelope().expect("envelope");
        assert_eq!(envelope.payload["id"], "com.example.emitter");
        assert_eq!(envelope.payload["name"], "hello");
        assert_eq!(envelope.payload["payload"]["x"], 1);

        fs::remove_dir_all(base).ok();
    }

    fn write_capability_plugin(
        root: &Path,
        dir_name: &str,
        id: &str,
        permissions: &[&str],
        module: &str,
    ) -> std::path::PathBuf {
        let dir = root.join(dir_name);
        std::fs::create_dir_all(&dir).expect("plugin dir");
        let manifest = serde_json::json!({
            "id": id,
            "name": "示例能力插件",
            "version": "0.1.0",
            "kind": "capability",
            "apiVersion": "1",
            "entry": "main.wasm",
            "capabilities": ["scanner.anime"],
            "permissions": permissions
        });
        std::fs::write(dir.join("manifest.json"), manifest.to_string()).expect("manifest");
        // 沙箱同时接受 wasm 二进制与 wat 文本，测试里直接用文本省掉构建步骤。
        std::fs::write(dir.join("main.wasm"), module).expect("module");
        dir
    }

    #[test]
    fn plugin_invoke_runs_demo_scanner() {
        // 直接登记仓库里的示例插件，保证交付物本身可执行。
        let example = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/demo-scanner");
        let base = temp_root("plugin-invoke-demo");
        let services = Arc::new(services(&base));
        services
            .plugin_install(example.to_str().expect("path"))
            .expect("install");
        services
            .plugin_set_enabled("com.hashita.demo-scanner", true)
            .expect("enable");

        let result = services
            .plugin_invoke(
                "com.hashita.demo-scanner",
                serde_json::json!({ "file": "[Group] 夏日重现 - 12 [1080p].mkv" }),
            )
            .expect("invoke");

        assert_eq!(result.id, "com.hashita.demo-scanner");
        assert_eq!(result.output["episode"], 12);
        assert_eq!(result.output["season"], 1);
        assert_eq!(result.output["title"], "夏日重现");
        assert!(!result.logs.is_empty(), "插件日志应被回传");
        assert!(result.logs[0].contains("[info]"));

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_invoke_requires_enabled_capability() {
        let base = temp_root("plugin-invoke-kind");
        let root = base.join("plugins");
        std::fs::create_dir_all(&root).expect("root");
        write_ui_plugin(&root, "panel");
        let services = Arc::new(services(&base));
        services
            .plugin_set_enabled("com.example.panel", true)
            .expect("enable");

        let err = services
            .plugin_invoke("com.example.panel", serde_json::Value::Null)
            .expect_err("UI 插件不能执行");
        assert!(err.to_string().contains("capability"), "实际：{err}");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_invoke_stops_runaway_module() {
        let base = temp_root("plugin-invoke-timeout");
        let root = base.join("plugins");
        std::fs::create_dir_all(&root).expect("root");
        write_capability_plugin(
            &root,
            "spin",
            "com.example.spin",
            &[],
            r#"
(module
  (memory (export "memory") 1)
  (func (export "alloc") (param $len i32) (result i32) (i32.const 1024))
  (func (export "invoke") (param $ptr i32) (param $len i32) (result i64)
    (loop $spin (br $spin))
    (i64.const 0)))
"#,
        );

        let services = Arc::new(services(&base));
        services
            .plugin_set_enabled("com.example.spin", true)
            .expect("enable");
        let err = services
            .plugin_invoke("com.example.spin", serde_json::Value::Null)
            .expect_err("死循环应被中止");
        assert_eq!(err.code(), "plugin_error");
        assert!(err.to_string().contains("指令预算"), "实际：{err}");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn plugin_invoke_exposes_items_only_with_permission() {
        let base = temp_root("plugin-invoke-items");
        let root = base.join("plugins");
        std::fs::create_dir_all(&root).expect("root");
        let module = r#"
(module
  (import "hashita" "read_items" (func $read_items (result i64)))
  (memory (export "memory") 2)
  (global $next (mut i32) (i32.const 1024))
  (func (export "alloc") (param $len i32) (result i32)
    (local $ptr i32)
    (local.set $ptr (global.get $next))
    (global.set $next (i32.add (global.get $next) (local.get $len)))
    (local.get $ptr))
  (func (export "invoke") (param $ptr i32) (param $len i32) (result i64)
    (call $read_items)))
"#;
        write_capability_plugin(
            &root,
            "reader",
            "com.example.reader",
            &["read:library"],
            module,
        );
        write_capability_plugin(&root, "blind", "com.example.blind", &[], module);

        let services = Arc::new(services(&base));
        let (_show, _id) = anime_item(&services, &base);
        services
            .plugin_set_enabled("com.example.reader", true)
            .expect("enable");
        services
            .plugin_set_enabled("com.example.blind", true)
            .expect("enable");

        let allowed = services
            .plugin_invoke("com.example.reader", serde_json::Value::Null)
            .expect("有权限应放行");
        assert!(allowed
            .output
            .as_array()
            .is_some_and(|list| !list.is_empty()));

        let err = services
            .plugin_invoke("com.example.blind", serde_json::Value::Null)
            .expect_err("缺权限应拒绝");
        assert!(err.to_string().contains("read:library"), "实际：{err}");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn explorer_visible_path_strips_verbatim_prefix() {
        assert_eq!(
            explorer_visible_path(Path::new(r"\\?\D:\gamev\动画\第 01 集.mkv")),
            PathBuf::from(r"D:\gamev\动画\第 01 集.mkv")
        );
        assert_eq!(
            explorer_visible_path(Path::new(r"\\?\UNC\server\share\a.mkv")),
            PathBuf::from(r"\\server\share\a.mkv")
        );
        assert_eq!(
            explorer_visible_path(Path::new(r"D:\gamev\a.mkv")),
            PathBuf::from(r"D:\gamev\a.mkv")
        );
    }

    #[test]
    fn open_in_explorer_rejects_missing_target() {
        let base = temp_root("explorer-guard");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);

        // 不存在的文件：直接返回校验错误，不会真的拉起资源管理器。
        let err = services
            .open_in_explorer(&id, Some("nope.mkv"))
            .expect_err("文件不存在应拒绝");
        assert_eq!(err.code(), "validation_error");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn cache_stats_and_clear_work_on_cache_dir() {
        let base = temp_root("cache-stats");
        let services = services(&base);
        let cache_dir = base.join("meta");
        std::fs::create_dir_all(cache_dir.join("100")).expect("subject a");
        std::fs::create_dir_all(cache_dir.join("200")).expect("subject b");
        fs::write(cache_dir.join("100").join("subject.json"), b"{\"id\":100}").expect("file a");
        fs::write(cache_dir.join("200").join("cover.txt"), b"0123456789").expect("file b");

        services
            .save_settings(&SettingsInput {
                metadata_cache_dir: Some(cache_dir.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");

        let stats = services.metadata_cache_stats().expect("stats");
        assert_eq!(stats.subject_dirs, 2);
        assert_eq!(stats.file_count, 2);
        assert_eq!(stats.total_bytes, 10 + 10);

        let cleared = services.clear_metadata_cache().expect("clear");
        assert_eq!(cleared.removed_dirs, 2);
        assert_eq!(cleared.freed_bytes, 10 + 10);
        assert!(services.metadata_cache_stats().expect("stats").subject_dirs == 0);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn trash_items_reports_success_and_failure_per_item() {
        let base = temp_root("batch-trash");
        let services = services(&base);
        let (show, id) = anime_item(&services, &base);

        let report = services
            .trash_items(&[id.clone(), "missing-id".to_owned()])
            .expect("batch trash");
        assert_eq!(report.deleted, 1);
        assert_eq!(report.failed, 1, "不存在的条目应计入失败");
        assert!(!show.exists());
        assert!(services.get_item(&id).is_err());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn open_external_rejects_non_http_urls() {
        let base = temp_root("open-external");
        let services = services(&base);
        // 只校验协议白名单，不真的拉起浏览器。
        for bad in [
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "C:/x.exe",
        ] {
            let err = services.open_external(bad).expect_err("应拒绝");
            assert_eq!(err.code(), "validation_error", "{bad} 不应通过");
        }
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn play_next_episode_stops_at_last_episode() {
        let base = temp_root("next-episode");
        let services = services(&base);
        let (_show, id) = anime_item(&services, &base);

        // 只有 01 / 02 两集：从第 2 集往后没有了，应该返回 None 而不是报错。
        assert!(services
            .play_next_episode(&id, 2)
            .expect("查下一集")
            .is_none());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn delete_item_trash_removes_files_and_records() {
        let base = temp_root("delete-trash");
        let services = services(&base);
        let (show, id) = anime_item(&services, &base);
        services.set_progress(&id, 1, 300).expect("progress");
        let mut receiver = services.bus().subscribe();

        let report = services
            .delete_item(&id, DeleteMode::Trash, None)
            .expect("删除");

        assert_eq!(report.item_id, id);
        assert_eq!(report.mode, "trash");
        assert!(report.files_removed);
        assert!(!show.exists(), "目录应已被移入回收站");
        assert!(services.get_item(&id).is_err(), "记录应被删除");
        assert!(
            services.list_progress(&id).expect("progress").is_empty(),
            "进度应随条目级联删除"
        );

        let mut topics = Vec::new();
        while let Ok(event) = receiver.try_recv() {
            topics.push(event.topic().to_owned());
        }
        assert!(
            topics.iter().any(|topic| topic == "library:item:deleted"),
            "实际事件：{topics:?}"
        );

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn delete_item_permanent_requires_title_confirmation() {
        let base = temp_root("delete-confirm");
        let services = services(&base);
        let (show, id) = anime_item(&services, &base);

        let err = services
            .delete_item(&id, DeleteMode::Permanent, None)
            .expect_err("缺少确认词应拒绝");
        assert_eq!(err.code(), "validation_error");

        let err = services
            .delete_item(&id, DeleteMode::Permanent, Some("别的标题"))
            .expect_err("确认词不符应拒绝");
        assert_eq!(err.code(), "validation_error");
        assert!(show.exists(), "被拒绝时不能动文件");
        assert!(services.get_item(&id).is_ok(), "被拒绝时不能删记录");

        let report = services
            .delete_item(&id, DeleteMode::Permanent, Some("Test Show"))
            .expect("永久删除");
        assert_eq!(report.mode, "permanent");
        assert!(!show.exists(), "永久删除后目录不应存在");
        assert!(services.get_item(&id).is_err());

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn delete_item_rejects_folder_outside_root() {
        let base = temp_root("delete-outside");
        let services = services(&base);
        let (show, id) = anime_item(&services, &base);

        // 把动画根目录改到别处：条目目录落在根外，必须拒绝，避免误删任意路径。
        let other = base.join("other-root");
        fs::create_dir_all(&other).expect("other");
        services
            .save_settings(&SettingsInput {
                anime_root: Some(other.to_string_lossy().into()),
                ..Default::default()
            })
            .expect("save");

        let err = services
            .delete_item(&id, DeleteMode::Permanent, Some("Test Show"))
            .expect_err("根目录外应拒绝");
        assert_eq!(err.code(), "validation_error");
        assert!(show.exists());
        assert!(services.get_item(&id).is_ok());

        fs::remove_dir_all(base).ok();
    }

    // ---- 阶段三：内嵌播放后端与现有会话/进度/同步链路 ----

    struct FakeEmbedded {
        state: std::sync::Mutex<MpvState>,
        events: tokio::sync::broadcast::Sender<MpvEvent>,
        states: tokio::sync::broadcast::Sender<PlayerState>,
        resume_applied: std::sync::atomic::AtomicBool,
    }

    impl FakeEmbedded {
        fn new() -> Arc<Self> {
            let (events, _) = tokio::sync::broadcast::channel(64);
            let (states, _) = tokio::sync::broadcast::channel(8);
            Arc::new(Self {
                state: std::sync::Mutex::new(MpvState::default()),
                events,
                states,
                resume_applied: std::sync::atomic::AtomicBool::new(false),
            })
        }

        fn snapshot(&self) -> MpvState {
            self.state.lock().expect("state").clone()
        }

        fn set_position(&self, seconds: f64) {
            let mut state = self.state.lock().expect("state");
            state.position_seconds = Some(seconds);
        }

        fn finish(&self, reason: PlaybackEndReason) {
            let mut state = self.state.lock().expect("state");
            state.status = match reason {
                PlaybackEndReason::Eof => MpvStatus::Ended,
                PlaybackEndReason::Error => MpvStatus::Error,
                _ => MpvStatus::Stopped,
            };
            state.paused = false;
            state.last_end_reason = Some(reason);
        }

        fn seek_impl(&self, seconds: f64) -> PlayerResult<()> {
            if !seconds.is_finite() || seconds < 0.0 {
                return Err(PlayerError::MpvInvalidArgument(
                    "跳转位置必须是非负有限秒数".to_owned(),
                ));
            }
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            if !matches!(
                state.status,
                MpvStatus::Opening | MpvStatus::Playing | MpvStatus::Paused
            ) {
                return Err(PlayerError::MpvNotPlaying);
            }
            if let Some(duration) = state.duration_seconds {
                if duration > 0.0 && seconds > duration + 0.001 {
                    return Err(PlayerError::MpvInvalidArgument(
                        "跳转位置超过媒体时长".to_owned(),
                    ));
                }
            }
            state.position_seconds = Some(seconds);
            Ok(())
        }
    }

    fn fake_tracks() -> Vec<TrackInfo> {
        vec![
            TrackInfo {
                id: 1,
                kind: TrackKind::Video,
                title: None,
                lang: None,
                codec: Some("h264".to_owned()),
                selected: true,
                default: true,
                forced: false,
                external: false,
                external_filename: None,
            },
            TrackInfo {
                id: 1,
                kind: TrackKind::Audio,
                title: Some("English".to_owned()),
                lang: Some("eng".to_owned()),
                codec: Some("aac".to_owned()),
                selected: true,
                default: true,
                forced: false,
                external: false,
                external_filename: None,
            },
        ]
    }

    impl PlayerBackend for FakeEmbedded {
        fn name(&self) -> &'static str {
            "embedded-mpv"
        }

        fn play(&self, uri: &Path, start_seconds: u64) -> PlayerResult<u32> {
            if !uri.is_file() {
                return Err(PlayerError::MediaNotFound(uri.to_path_buf()));
            }
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            *state = MpvState {
                status: MpvStatus::Playing,
                position_seconds: Some(start_seconds as f64),
                duration_seconds: Some(120.0),
                tracks: fake_tracks(),
                audio_track_id: Some(1),
                video_track_id: Some(1),
                ..MpvState::default()
            };
            self.resume_applied
                .store(start_seconds > 0, std::sync::atomic::Ordering::Release);
            Ok(EMBEDDED_PID)
        }

        fn pause(&self) -> PlayerResult<()> {
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            if !matches!(
                state.status,
                MpvStatus::Opening | MpvStatus::Playing | MpvStatus::Paused
            ) {
                return Err(PlayerError::MpvNotPlaying);
            }
            state.status = MpvStatus::Paused;
            state.paused = true;
            Ok(())
        }

        fn seek(&self, seconds: u64) -> PlayerResult<()> {
            self.seek_impl(seconds as f64)
        }

        fn stop(&self) -> PlayerResult<()> {
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            state.status = MpvStatus::Stopped;
            state.paused = false;
            state.last_end_reason = Some(PlaybackEndReason::Stop);
            Ok(())
        }

        fn get_position(&self, pid: u32) -> PlayerResult<Option<u64>> {
            if pid != EMBEDDED_PID {
                return Ok(None);
            }
            let state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            Ok(state
                .position_seconds
                .map(|seconds| seconds.max(0.0) as u64))
        }

        fn on_state_change(&self) -> tokio::sync::broadcast::Receiver<PlayerState> {
            self.states.subscribe()
        }

        fn resume_applied(&self) -> bool {
            self.resume_applied
                .load(std::sync::atomic::Ordering::Acquire)
        }

        fn uses_process_liveness(&self) -> bool {
            false
        }

        fn session_alive(&self, pid: u32) -> bool {
            pid == EMBEDDED_PID
                && matches!(
                    self.snapshot().status,
                    MpvStatus::Opening | MpvStatus::Playing | MpvStatus::Paused
                )
        }

        fn single_session_pid(&self) -> Option<u32> {
            Some(EMBEDDED_PID)
        }

        fn is_embedded(&self) -> bool {
            true
        }

        fn finish_reason(&self, pid: u32) -> &'static str {
            if pid != EMBEDDED_PID {
                return "unknown";
            }
            match self.snapshot().last_end_reason {
                Some(PlaybackEndReason::Eof) => "eof",
                Some(PlaybackEndReason::Stop) => "stop",
                Some(PlaybackEndReason::Error) => "error",
                Some(PlaybackEndReason::Quit) => "quit",
                _ => "unknown",
            }
        }
    }

    impl EmbeddedPlayer for FakeEmbedded {
        fn subscribe_events(&self) -> tokio::sync::broadcast::Receiver<MpvEvent> {
            self.events.subscribe()
        }

        fn engine_handle(&self) -> Option<Arc<player_adapter::MpvEngine>> {
            None
        }

        fn is_initialized(&self) -> bool {
            true
        }

        fn current_state(&self) -> Option<MpvState> {
            Some(self.snapshot())
        }

        fn ensure_initialized(&self) -> PlayerResult<()> {
            Ok(())
        }

        fn play_resume(&self) -> PlayerResult<()> {
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            match state.status {
                MpvStatus::Paused | MpvStatus::Playing | MpvStatus::Opening => {
                    state.status = MpvStatus::Playing;
                    state.paused = false;
                    Ok(())
                }
                _ => Err(PlayerError::MpvNotPlaying),
            }
        }

        fn pause_playback(&self) -> PlayerResult<()> {
            PlayerBackend::pause(self)
        }

        fn stop_playback(&self) -> PlayerResult<()> {
            PlayerBackend::stop(self)
        }

        fn seek_to(&self, seconds: f64) -> PlayerResult<()> {
            self.seek_impl(seconds)
        }

        fn set_volume(&self, volume: f64) -> PlayerResult<()> {
            if !volume.is_finite() || !(0.0..=100.0).contains(&volume) {
                return Err(PlayerError::MpvInvalidArgument(
                    "音量必须在 0 到 100 之间".to_owned(),
                ));
            }
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            state.volume = volume;
            Ok(())
        }

        fn set_mute(&self, muted: bool) -> PlayerResult<()> {
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            state.muted = muted;
            Ok(())
        }

        fn set_speed(&self, speed: f64) -> PlayerResult<()> {
            if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
                return Err(PlayerError::MpvInvalidArgument(
                    "倍速必须在 0.25 到 4.0 之间".to_owned(),
                ));
            }
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            state.speed = speed;
            Ok(())
        }

        fn set_fullscreen_flag(&self, enabled: bool) -> PlayerResult<()> {
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            state.fullscreen = enabled;
            Ok(())
        }

        fn list_tracks(&self) -> PlayerResult<Vec<TrackInfo>> {
            Ok(self.snapshot().tracks)
        }

        fn select_track_kind(&self, kind: TrackKind, track_id: Option<i64>) -> PlayerResult<()> {
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            if let Some(id) = track_id {
                if !state
                    .tracks
                    .iter()
                    .any(|track| track.kind == kind && track.id == id)
                {
                    return Err(PlayerError::MpvInvalidArgument(format!(
                        "未知轨道（{kind:?}，{id}）"
                    )));
                }
            }
            for track in &mut state.tracks {
                if track.kind == kind {
                    track.selected = track_id == Some(track.id);
                }
            }
            match kind {
                TrackKind::Audio => state.audio_track_id = track_id,
                TrackKind::Subtitle => state.subtitle_track_id = track_id,
                TrackKind::Video => state.video_track_id = track_id,
                TrackKind::Unknown => {}
            }
            Ok(())
        }

        fn add_subtitle_file(&self, path: &Path) -> PlayerResult<()> {
            if !path.is_file() {
                return Err(PlayerError::SubtitleNotFound(path.to_path_buf()));
            }
            let mut state = self.state.lock().map_err(|_| PlayerError::LockPoisoned)?;
            let next_id = state
                .tracks
                .iter()
                .filter(|track| track.kind == TrackKind::Subtitle)
                .map(|track| track.id)
                .max()
                .unwrap_or(0)
                + 1;
            for track in &mut state.tracks {
                if track.kind == TrackKind::Subtitle {
                    track.selected = false;
                }
            }
            state.tracks.push(TrackInfo {
                id: next_id,
                kind: TrackKind::Subtitle,
                title: None,
                lang: None,
                codec: Some("subrip".to_owned()),
                selected: true,
                default: false,
                forced: false,
                external: true,
                external_filename: Some(path.to_string_lossy().into_owned()),
            });
            state.subtitle_track_id = Some(next_id);
            Ok(())
        }

        fn shutdown(&self) {}
    }

    fn embedded_services(base: &Path, fake: Arc<FakeEmbedded>) -> Services {
        let embedded: Arc<dyn EmbeddedPlayer> = fake.clone();
        let backend: Arc<dyn PlayerBackend> = fake;
        Services::build_full_with_embedded(
            &base.join("library.db"),
            &base.join("cache"),
            Arc::new(InMemoryTokenStore::new()),
            None,
            test_remover(),
            embedded,
            backend,
        )
        .expect("embedded services")
    }

    #[test]
    fn embedded_playback_reuses_player_progress_guards_and_finishes_once() {
        let base = temp_root("embedded-playback");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let invalid = services
            .save_settings(&SettingsInput {
                playback_mode: Some("bogus".into()),
                ..Default::default()
            })
            .expect_err("非法播放方式");
        assert_eq!(invalid.code(), "validation_error");

        let (_show, id) = anime_item(&services, &base);
        assert_eq!(
            services.get_settings().expect("settings").playback_mode,
            "embedded"
        );
        services.set_progress(&id, 1, 30).expect("seed");

        let session = services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        assert_eq!(session.episode, 1);
        assert_eq!(session.pid, EMBEDDED_PID);
        assert_eq!(session.start_seconds, 30);
        assert!(session.resume_applied, "内嵌引擎应从已有进度续播");

        let active = services.active_sessions().expect("active");
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].pid, EMBEDDED_PID);
        assert!(active[0].position_seconds >= 30);

        let state = services.player_get_state().expect("state");
        assert_eq!(state.mode, "embedded");
        assert!(state.active);
        assert_eq!(state.item_id.as_deref(), Some(id.as_str()));
        assert_eq!(state.episode, Some(1));
        assert_eq!(state.tracks.len(), 2);
        assert_eq!(services.player_get_tracks().expect("tracks").len(), 2);

        // 统一控制命令与参数校验。
        assert!(services.player_pause().expect("pause").paused);
        assert!(!services.player_play().expect("resume").paused);
        assert_eq!(services.player_set_volume(40.0).expect("vol").volume, 40.0);
        assert!(services.player_set_mute(true).expect("mute").muted);
        assert_eq!(services.player_set_speed(1.5).expect("speed").speed, 1.5);
        assert_eq!(
            services.player_seek(12.0).expect("seek").position_seconds,
            Some(12.0)
        );
        let after_seek = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert_eq!(after_seek.watched_seconds, 12, "seek 后应立即同步本地进度");
        assert_eq!(
            services.player_set_volume(150.0).unwrap_err().code(),
            "player_invalid_argument"
        );
        assert_eq!(
            services
                .player_select_track("unknown", None)
                .unwrap_err()
                .code(),
            "player_invalid_argument"
        );
        let sub_path = base.join("sub.srt");
        fs::write(
            &sub_path,
            "1
00:00:00,000 --> 00:00:02,000
hello
",
        )
        .expect("sub");
        let with_sub = services
            .player_add_subtitle(&sub_path.to_string_lossy())
            .expect("add sub");
        assert!(with_sub
            .tracks
            .iter()
            .any(|track| track.external && track.selected));
        assert_eq!(
            services
                .player_add_subtitle(&base.join("missing.srt").to_string_lossy())
                .unwrap_err()
                .code(),
            "player_subtitle_not_found"
        );
        services
            .player_select_track("subtitle", None)
            .expect("disable subtitle");
        assert!(services
            .player_get_state()
            .expect("state")
            .subtitle_track_id
            .is_none());

        // 播放中手动校正：同步 seek 内嵌引擎并被 Player::rebase 保护，不被下一轮覆盖。
        services.set_progress(&id, 1, 60).expect("correct");
        assert_eq!(fake.snapshot().position_seconds, Some(60.0));
        services.tick().expect("tick");
        let stored = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert_eq!(stored.watched_seconds, 60);

        // 活跃会话阻止删除和清空。
        assert_eq!(
            services
                .delete_item(&id, DeleteMode::Permanent, Some("Test Show"))
                .unwrap_err()
                .code(),
            "validation_error"
        );
        assert_eq!(
            services.clear_items(None).unwrap_err().code(),
            "validation_error"
        );

        // 结束事件只收尾一次并写入最终进度；重复事件不重复广播。
        fake.set_position(75.0);
        fake.finish(PlaybackEndReason::Eof);
        let mut events = services.bus().subscribe();
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Eof,
        });
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Eof,
        });
        let mut legacy_finished = 0usize;
        let mut unified_finished = 0usize;
        let mut finished_reason = None;
        while let Ok(event) = events.try_recv() {
            match event.as_ref() {
                AppEvent::PlayerSessionFinished { embedded, .. } => {
                    legacy_finished += 1;
                    assert!(*embedded);
                }
                AppEvent::PlayerPlaybackFinished {
                    reason, embedded, ..
                } => {
                    unified_finished += 1;
                    finished_reason = Some((reason.clone(), *embedded));
                }
                _ => {}
            }
        }
        assert_eq!(legacy_finished, 1);
        assert_eq!(unified_finished, 1);
        assert_eq!(finished_reason, Some(("eof".to_owned(), true)));
        assert!(services.active_sessions().expect("active").is_empty());
        let final_progress = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert_eq!(final_progress.watched_seconds, 75);
        assert!(final_progress.completed, "播放到 EOF 应标记完成");

        // 自动连播/上一集/最后一集继续复用现有条目解析。
        let next = services
            .play_next_episode(&id, 1)
            .expect("next")
            .expect("ep2");
        assert_eq!(next.episode, 2);
        assert_eq!(next.pid, EMBEDDED_PID);
        let previous = services
            .player_previous(None, None)
            .expect("previous")
            .expect("ep1");
        assert_eq!(previous.episode, 1);
        assert_eq!(
            previous.start_seconds, 0,
            "已看完的第 1 集重播应从 0 开始，而不是从片尾续播"
        );
        assert!(services
            .play_next_episode(&id, 2)
            .expect("last next")
            .is_none());

        // 全屏标记与 stop 命令：停止后立即收尾，再播放返回 not_playing。
        assert!(
            services
                .player_fullscreen(true)
                .expect("fullscreen")
                .fullscreen
        );
        let stopped = services.player_stop().expect("stop");
        assert_eq!(stopped.status, "stopped");
        assert!(!stopped.active);
        assert!(services.active_sessions().expect("active").is_empty());
        assert_eq!(
            services.player_play().unwrap_err().code(),
            "player_not_playing"
        );

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn embedded_only_eof_enqueues_completion_once_and_replay_starts_from_zero() {
        let base = temp_root("embedded-sync-complete");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");

        let mut events = services.bus().subscribe();
        let drain_finished = |events: &mut tokio::sync::broadcast::Receiver<Arc<AppEvent>>| {
            let mut count = 0;
            while let Ok(event) = events.try_recv() {
                if matches!(event.as_ref(), AppEvent::PlayerPlaybackFinished { .. }) {
                    count += 1;
                    services.handle_progress_sync_event(event.as_ref());
                }
            }
            count
        };

        // 中途停止：保存进度、未完成、不进同步队列。
        services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        fake.set_position(75.0);
        fake.finish(PlaybackEndReason::Stop);
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Stop,
        });
        assert_eq!(drain_finished(&mut events), 1);
        let stopped = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert_eq!(stopped.watched_seconds, 75);
        assert!(!stopped.completed);
        assert!(
            services.list_sync_queue().expect("queue").is_empty(),
            "中途退出不能把未看完的剧集推成看过"
        );

        // 重新播放并播到 EOF：写入完成、入队一条完成记录。
        let resumed = services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("replay");
        assert_eq!(resumed.start_seconds, 75, "未完成的进度应续播");
        fake.set_position(120.0);
        fake.finish(PlaybackEndReason::Eof);
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Eof,
        });
        assert_eq!(drain_finished(&mut events), 1);
        let completed = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert_eq!(completed.watched_seconds, 120);
        assert!(completed.completed);
        let queue = services.list_sync_queue().expect("queue");
        assert_eq!(queue.len(), 1, "完成事件应进入同步队列");
        assert_eq!(queue[0].op, "progress");

        // 重复结束事件 / 重复完成通知不重复入队。
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Eof,
        });
        assert_eq!(drain_finished(&mut events), 0, "重复结束事件不重复广播");
        services
            .enqueue_session_progress(&id, 1, 120)
            .expect("duplicate completion");
        assert_eq!(
            services.list_sync_queue().expect("queue").len(),
            1,
            "相同看过状态的完成记录不重复入队"
        );

        // 已看完的一集重新播放应从 0 开始，并清除完成标记。
        let replay = services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("replay completed");
        assert_eq!(replay.start_seconds, 0);
        let reset = services
            .list_progress(&id)
            .expect("progress")
            .into_iter()
            .find(|row| row.episode == 1)
            .expect("row");
        assert_eq!(reset.watched_seconds, 0);
        assert!(!reset.completed, "重播开始后清除完成标记");

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn embedded_event_bridge_publishes_unified_camel_case_events() {
        let base = temp_root("embedded-events");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let (_show, id) = anime_item(&services, &base);
        services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        let mut events = services.bus().subscribe();
        services.process_embedded_event(MpvEvent::FileLoaded {
            path: "D:/anime/show/01.mkv".into(),
            duration_seconds: Some(120.0),
        });
        services.process_embedded_event(MpvEvent::TimeChanged {
            position_seconds: 3.5,
            duration_seconds: Some(120.0),
        });
        services.process_embedded_event(MpvEvent::TracksChanged {
            tracks: fake_tracks(),
            audio_track_id: Some(1),
            subtitle_track_id: None,
            video_track_id: Some(1),
        });
        services.process_embedded_event(MpvEvent::Error {
            message: "boom".into(),
            path: Some("D:/anime/show/01.mkv".into()),
        });

        let mut topics: Vec<String> = Vec::new();
        let mut track_envelope_checked = false;
        let mut time_payload_checked = false;
        while let Ok(event) = events.try_recv() {
            topics.push(event.topic().to_owned());
            let envelope = event.to_envelope().expect("envelope");
            if envelope.topic == "player:time:updated" {
                assert_eq!(envelope.payload["itemId"], id);
                assert_eq!(envelope.payload["episode"], 1);
                assert!((envelope.payload["positionSeconds"].as_f64().unwrap() - 3.5).abs() < 1e-6);
                time_payload_checked = true;
            }
            if envelope.topic == "player:track:changed" {
                assert_eq!(
                    envelope.payload["tracks"][0]["externalFileName"],
                    serde_json::Value::Null
                );
                assert_eq!(envelope.payload["audioTrackId"], 1);
                track_envelope_checked = true;
            }
        }
        for expected in [
            "player:state:changed",
            "player:video:changed",
            "player:render:ready",
            "player:time:updated",
            "player:track:changed",
            "player:error:occurred",
        ] {
            assert!(
                topics.iter().any(|topic| topic == expected),
                "缺少统一事件 {expected}，实际：{topics:?}"
            );
        }
        assert!(track_envelope_checked);
        assert!(time_payload_checked);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn play_history_tracks_regular_and_special_without_overwriting() {
        let base = temp_root("play-history");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let (show, id) = anime_item(&services, &base);
        let specials = show.join("SPs");
        fs::create_dir_all(&specials).expect("specials");
        fs::write(specials.join("SP 01.mkv"), b"x").expect("sp1");
        fs::write(specials.join("SP 02.mkv"), b"x").expect("sp2");
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");

        let detail = services.get_item(&id).expect("detail");
        let special_file = detail
            .files
            .iter()
            .find(|file| file.special)
            .expect("special file");
        let special_episode = special_file.episode.expect("special episode");
        assert_eq!(special_episode, 3, "特典接在正片之后拿全局唯一集号");

        // 重复开始同一集：历史只有一行（更新而不是新增），状态为观看中。
        services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play ep1");
        services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("replay ep1");
        let history = services.list_play_history(None).expect("history");
        assert_eq!(history.len(), 1, "同一集重复播放不应产生重复历史");
        assert_eq!(history[0].episode, 1);
        assert_eq!(history[0].status, "watching");
        assert!(!history[0].special);

        // 播到 EOF：完成标记与观看状态更新为已看完。
        fake.set_position(120.0);
        fake.finish(PlaybackEndReason::Eof);
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Eof,
        });
        let history = services.list_play_history(None).expect("history");
        assert_eq!(history[0].status, "watched");
        assert!(history[0].completed);
        assert_eq!(history[0].watched_seconds, 120);

        // 播放特典：历史单独一行、进度互不覆盖，且不进入 Bangumi 同步队列。
        let played = services
            .play_episode(&id, &special_file.name)
            .expect("play special");
        assert_eq!(played.episode, special_episode);
        let progress = services.list_progress(&id).expect("progress");
        let regular = progress
            .iter()
            .find(|row| row.episode == 1 && row.source == "local")
            .expect("regular row");
        assert_eq!(regular.watched_seconds, 120);
        assert!(regular.completed);
        let special_row = progress
            .iter()
            .find(|row| row.episode == special_episode && row.source == "local")
            .expect("special row");
        assert_eq!(special_row.watched_seconds, 0);
        assert!(!special_row.completed);
        let history = services.list_play_history(None).expect("history");
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].episode, special_episode, "最近播放排在最前");
        assert!(history[0].special);
        assert_eq!(history[0].special_index, Some(1));
        services
            .set_progress(&id, special_episode, 20)
            .expect("special progress");
        assert!(
            services.list_sync_queue().expect("queue").is_empty(),
            "特典不参与云端同步"
        );

        // 手动校正为 0 秒 = 未看：移除对应历史；>0 则补齐/刷新历史。
        services
            .set_progress(&id, special_episode, 0)
            .expect("clear special");
        let history = services.list_play_history(None).expect("history");
        assert!(history.iter().all(|row| row.episode != special_episode));
        services.set_progress(&id, 2, 30).expect("manual ep2");
        let history = services.list_play_history(None).expect("history");
        let manual = history
            .iter()
            .find(|row| row.episode == 2)
            .expect("manual history");
        assert_eq!(manual.file_name, "Test Show - 02.mkv");
        assert_eq!(manual.status, "watching");
        assert_eq!(manual.watched_seconds, 30);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn failed_playback_does_not_leave_empty_history_row() {
        let base = temp_root("failed-history");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let (_show, id) = anime_item(&services, &base);
        services
            .bind_bangumi_subject(&id, Some(400602))
            .expect("bind");
        let mut events = services.bus().subscribe();
        services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        assert_eq!(
            services.list_play_history(None).expect("history").len(),
            1,
            "开始播放时记录历史"
        );
        fake.finish(PlaybackEndReason::Error);
        services.process_embedded_event(MpvEvent::PlaybackEnded {
            reason: PlaybackEndReason::Error,
        });
        while let Ok(event) = events.try_recv() {
            services.handle_progress_sync_event(event.as_ref());
        }
        assert!(
            services
                .list_play_history(None)
                .expect("history")
                .is_empty(),
            "加载失败且 0 秒的会话不应留在播放历史里"
        );
        assert!(
            services.list_sync_queue().expect("queue").is_empty(),
            "错误退出不入同步队列"
        );
        assert!(services.active_sessions().expect("active").is_empty());
        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn auto_next_stays_within_same_content_class() {
        let base = temp_root("auto-next-class");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let (show, id) = anime_item(&services, &base);
        let specials = show.join("SPs");
        fs::create_dir_all(&specials).expect("specials");
        fs::write(specials.join("SP 01.mkv"), b"x").expect("sp1");
        fs::write(specials.join("SP 02.mkv"), b"x").expect("sp2");

        let next = services
            .play_next_episode(&id, 1)
            .expect("next")
            .expect("ep2");
        assert_eq!(next.episode, 2);
        assert!(
            services
                .play_next_episode(&id, 2)
                .expect("end of main")
                .is_none(),
            "正片最后一集结束后不应自动跳进特典"
        );
        assert!(
            services
                .play_previous_episode(&id, 3)
                .expect("first special has no previous")
                .is_none(),
            "特典的上一集不应跨回正片"
        );
        let special_next = services
            .play_next_episode(&id, 3)
            .expect("special next")
            .expect("special 2");
        assert_eq!(special_next.episode, 4);
        assert!(services
            .play_next_episode(&id, 4)
            .expect("end of specials")
            .is_none());
        let special_previous = services
            .play_previous_episode(&id, 4)
            .expect("special previous")
            .expect("special 1");
        assert_eq!(special_previous.episode, 3);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn unparsed_video_files_use_sequential_episodes_and_history() {
        let base = temp_root("unparsed-videos");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let anime = base.join("anime");
        let show = anime.join("[Group] No Episode Show");
        fs::create_dir_all(&show).expect("show");
        fs::write(show.join("first cut.mkv"), b"x").expect("first");
        fs::write(show.join("second cut.mkv"), b"x").expect("second");
        services
            .save_settings(&SettingsInput {
                anime_root: Some(anime.to_string_lossy().into()),
                game_root: None,
                resource_roots: None,
                metadata_cache_dir: None,
                player_path: None,
                ..Default::default()
            })
            .expect("save");
        services.scan().expect("scan");
        let id = services.list_items(None).expect("list")[0].id.clone();

        // 没有集号的文件按顺序补号，播放、进度与历史共用同一个入口集号。
        let detail = services.get_item(&id).expect("detail");
        let episodes: Vec<Option<u32>> = detail.files.iter().map(|file| file.episode).collect();
        assert_eq!(episodes, [Some(1), Some(2)]);
        let session = services.play_episode(&id, "second cut.mkv").expect("play");
        assert_eq!(session.episode, 2);
        let history = services.list_play_history(None).expect("history");
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].episode, 2);
        assert_eq!(history[0].file_name, "second cut.mkv");
        assert!(!history[0].special);

        fs::remove_dir_all(base).ok();
    }

    #[test]
    fn player_settings_persist_validate_and_control_resume() {
        let base = temp_root("player-settings");
        let fake = FakeEmbedded::new();
        let services = embedded_services(&base, fake.clone());
        services
            .save_settings(&SettingsInput {
                playback_mode: Some("embedded".into()),
                ..Default::default()
            })
            .expect("mode");
        let (_show, id) = anime_item(&services, &base);
        services.set_progress(&id, 1, 30).expect("seed progress");

        // 关闭断点续播：即使已有进度也从 0 开始；其余字段规范化后持久化。
        let input = PlayerSettings {
            resume_playback: false,
            default_speed: 1.25,
            subtitle_font: "  Noto Sans CJK SC  ".to_owned(),
            subtitle_color: "#ff0000".to_owned(),
            subtitle_position: "top".to_owned(),
            audio_language: "jpn".to_owned(),
            ..PlayerSettings::default()
        };
        let saved = services.save_player_settings(input).expect("save settings");
        assert!(saved.hints.is_empty(), "无引擎时只持久化，不产生运行时提示");
        assert_eq!(saved.settings.subtitle_font, "Noto Sans CJK SC");
        assert_eq!(saved.settings.subtitle_color, "#FF0000");
        let stored = services.get_player_settings().expect("get settings");
        assert!(!stored.resume_playback);
        assert_eq!(stored.default_speed, 1.25);
        assert_eq!(stored.audio_language, "jpn");

        let session = services
            .play_episode(&id, "Test Show - 01.mkv")
            .expect("play");
        assert_eq!(session.start_seconds, 0, "关闭断点续播后应从 0 开始");
        assert!(!session.resume_applied);

        // 非法值与保留的高级参数必须拒绝，且不覆盖已保存配置。
        let mut bad = stored.clone();
        bad.subtitle_font_size = 500;
        assert_eq!(
            services
                .save_player_settings(bad)
                .expect_err("bad size")
                .code(),
            "validation_error"
        );
        let mut reserved = stored.clone();
        reserved.extra_args = "vo=libmpv".to_owned();
        assert_eq!(
            services
                .save_player_settings(reserved)
                .expect_err("reserved extra arg")
                .code(),
            "validation_error"
        );
        assert_eq!(services.get_player_settings().expect("still saved"), stored);

        // 恢复默认清除持久化键，回到默认值；引擎未初始化时统计返回空快照。
        let reset = services.reset_player_settings().expect("reset");
        assert_eq!(reset.settings, PlayerSettings::default());
        assert_eq!(
            services.get_player_settings().expect("default"),
            PlayerSettings::default()
        );
        let stats = services.player_get_stats().expect("stats");
        assert!(stats.fps.is_none() && stats.video_codec.is_none());

        fs::remove_dir_all(base).ok();
    }
}
