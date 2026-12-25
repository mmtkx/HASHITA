use std::sync::Arc;

use launcher::RunningGame;
use library_core::model::{ItemKind, NsfwState};
use player_adapter::{ActiveSession, PlayingSession};
use tauri::{Manager, State};

use crate::dirs;
use crate::dto::{
    AccountDto, AppFolderDto, AutoMatchReportDto, BangumiStatusDto, BatchDeleteDto,
    BatchRefreshDto, CacheClearDto, CacheStatsDto, CategoryDirRootDto, CategoryDto,
    CategoryImportItemDto, CategoryImportResultDto, CollectionDto, ConflictDto, DeleteItemDto,
    DirListingDto, EpisodeTitleDto, FileEntryDto, FileMetadataDto, GameStatusDto, ImportReportDto,
    ImportTargetsDto, ItemCandidateDto, ItemDetailDto, ItemSummaryDto, MetadataCacheDto,
    NsfwRescanDto, PlayHistoryDto, PlayerChapterDto, PlayerStateDto, PlayerStatsDto,
    PlayerTrackDto, PluginEntryDto, PluginInvocationDto, PluginOverviewDto, ProgressDto,
    PullReportDto, PushReportDto, ResolveReportDto, ScanSummaryDto, SettingsDto, SubjectPreviewDto,
    SubjectSearchHitDto, SyncQueueDto, SyncStatsDto, UpdateCheckDto,
};
use crate::error::{ApiResult, AppError};
use crate::logs::LogInfoDto;
use crate::player_settings::{PlayerSettings, PlayerSettingsUpdate};
use crate::services::Services;
use crate::settings::{BangumiConfigInput, SettingsInput};

/// 所有 command 都是「异步外壳 + 阻塞内核」：rusqlite 与文件系统遍历都是阻塞操作，
/// 放到 spawn_blocking 线程池，避免占用异步运行时线程（ADR-012）。
async fn run_blocking<T, F>(work: F) -> ApiResult<T>
where
    T: Send + 'static,
    F: FnOnce() -> ApiResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|err| AppError::Join(err.to_string()))?
}

#[tauri::command]
pub async fn get_settings(services: State<'_, Arc<Services>>) -> ApiResult<SettingsDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.get_settings()).await
}

#[tauri::command]
pub async fn save_settings(
    services: State<'_, Arc<Services>>,
    input: SettingsInput,
) -> ApiResult<SettingsDto> {
    let services = Arc::clone(services.inner());
    let worker = Arc::clone(&services);
    let (dto, roots_changed) = run_blocking(move || {
        let before = worker.get_settings()?;
        let after = worker.save_settings(&input)?;
        // 只有「根目录列表」变化才值得重扫：改播放器路径、插件目录都不需要。
        let changed = before.resource_roots != after.resource_roots;
        Ok((after, changed))
    })
    .await?;

    if roots_changed && !dto.resource_roots.is_empty() {
        services.spawn_auto_import();
    }
    Ok(dto)
}

/// 清理配置里已不存在的资源目录（只改配置，不删文件）；返回被移除的路径。
#[tauri::command]
pub async fn prune_resource_roots(services: State<'_, Arc<Services>>) -> ApiResult<Vec<String>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.prune_resource_roots()).await
}

#[tauri::command]
pub async fn scan_library(services: State<'_, Arc<Services>>) -> ApiResult<ScanSummaryDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.scan()).await
}

#[tauri::command]
pub async fn list_items(
    services: State<'_, Arc<Services>>,
    kind: Option<ItemKind>,
) -> ApiResult<Vec<ItemSummaryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_items(kind)).await
}

#[tauri::command]
pub async fn get_item(services: State<'_, Arc<Services>>, id: String) -> ApiResult<ItemDetailDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.get_item(&id)).await
}

/// 手动绑定 Bangumi 条目 ID（M1 只落库 + 触发占位事件，不调用 API）。
#[tauri::command]
pub async fn bind_bangumi_subject(
    services: State<'_, Arc<Services>>,
    item_id: String,
    subject_id: Option<i64>,
) -> ApiResult<ItemSummaryDto> {
    let services = Arc::clone(services.inner());
    let refresh_id = item_id.clone();
    let bind_services = Arc::clone(&services);
    let item =
        run_blocking(move || bind_services.bind_bangumi_subject(&item_id, subject_id)).await?;
    // 绑定成功后自动拉取云端收藏并缓存元数据（后台执行，不阻塞界面）。
    if item.bangumi_subject_id.is_some() {
        let refresh_services = Arc::clone(&services);
        tauri::async_runtime::spawn(async move {
            if let Err(err) = refresh_services.refresh_item(&refresh_id).await {
                tracing::warn!(item = %refresh_id, error = %err, "绑定后拉取失败");
            }
        });
    }
    Ok(item)
}

#[tauri::command]
pub async fn list_subdirs(path: Option<String>) -> ApiResult<DirListingDto> {
    run_blocking(move || dirs::list_subdirs(path.as_deref())).await
}

#[tauri::command]
pub async fn list_exe_files(path: String) -> ApiResult<Vec<FileEntryDto>> {
    run_blocking(move || dirs::list_exe_files(&path)).await
}

#[tauri::command]
pub async fn game_status(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<GameStatusDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.game_status(&item_id)).await
}

#[tauri::command]
pub async fn set_game_binding(
    services: State<'_, Arc<Services>>,
    item_id: String,
    exe_path: String,
) -> ApiResult<GameStatusDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_game_binding(&item_id, &exe_path)).await
}

/// 启动游戏。未绑定可执行文件时返回 code = binding_missing，由前端弹选择器。
#[tauri::command]
pub async fn start_game(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<RunningGame> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.start_game(&item_id)).await
}

#[tauri::command]
pub async fn running_games(services: State<'_, Arc<Services>>) -> ApiResult<Vec<RunningGame>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.running_games()).await
}

#[tauri::command]
pub async fn active_sessions(services: State<'_, Arc<Services>>) -> ApiResult<Vec<ActiveSession>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.active_sessions()).await
}

/// 播放条目内的单个文件（逐集播放）。
#[tauri::command]
pub async fn play_episode(
    services: State<'_, Arc<Services>>,
    item_id: String,
    file_name: String,
) -> ApiResult<PlayingSession> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.play_episode(&item_id, &file_name)).await
}

/// 播放「指定集之后」的第一集；已是最后一集时返回 null。
#[tauri::command]
pub async fn play_next_episode(
    services: State<'_, Arc<Services>>,
    item_id: String,
    episode: u32,
) -> ApiResult<Option<PlayingSession>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.play_next_episode(&item_id, episode)).await
}

// ---- 统一播放器命令（阶段三：内嵌 libmpv / 外部播放器兼容） ----

/// 打开条目内指定文件播放（按设置选择内嵌 / 外部 / 系统默认播放器）。
#[tauri::command]
pub async fn player_open(
    services: State<'_, Arc<Services>>,
    item_id: String,
    file_name: String,
) -> ApiResult<PlayingSession> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_open(&item_id, &file_name)).await
}

#[tauri::command]
pub async fn player_play(services: State<'_, Arc<Services>>) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_play()).await
}

#[tauri::command]
pub async fn player_pause(services: State<'_, Arc<Services>>) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_pause()).await
}

#[tauri::command]
pub async fn player_stop(services: State<'_, Arc<Services>>) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_stop()).await
}

/// 拖动进度条期间实时跳转主画面（只 seek 引擎，不写进度 / 不重置会话基线）。
#[tauri::command]
pub async fn player_scrub(services: State<'_, Arc<Services>>, seconds: f64) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_scrub(seconds)).await
}

#[tauri::command]
pub async fn player_seek(
    services: State<'_, Arc<Services>>,
    seconds: f64,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_seek(seconds)).await
}

#[tauri::command]
pub async fn player_set_volume(
    services: State<'_, Arc<Services>>,
    volume: f64,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_set_volume(volume)).await
}

#[tauri::command]
pub async fn player_set_mute(
    services: State<'_, Arc<Services>>,
    muted: bool,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_set_mute(muted)).await
}

#[tauri::command]
pub async fn player_set_speed(
    services: State<'_, Arc<Services>>,
    speed: f64,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_set_speed(speed)).await
}

#[tauri::command]
pub async fn player_get_state(services: State<'_, Arc<Services>>) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_get_state()).await
}

#[tauri::command]
pub async fn player_get_tracks(
    services: State<'_, Arc<Services>>,
) -> ApiResult<Vec<PlayerTrackDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_get_tracks()).await
}

#[tauri::command]
pub async fn player_select_track(
    services: State<'_, Arc<Services>>,
    kind: String,
    track_id: Option<i64>,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_select_track(&kind, track_id)).await
}

#[tauri::command]
pub async fn player_add_subtitle(
    services: State<'_, Arc<Services>>,
    path: String,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_add_subtitle(&path)).await
}

/// 下一集；省略 itemId/episode 时以当前活动会话为准。
#[tauri::command]
pub async fn player_next(
    services: State<'_, Arc<Services>>,
    item_id: Option<String>,
    episode: Option<u32>,
) -> ApiResult<Option<PlayingSession>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_next(item_id.as_deref(), episode)).await
}

/// 上一集；省略 itemId/episode 时以当前活动会话为准。
#[tauri::command]
pub async fn player_previous(
    services: State<'_, Arc<Services>>,
    item_id: Option<String>,
    episode: Option<u32>,
) -> ApiResult<Option<PlayingSession>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_previous(item_id.as_deref(), episode)).await
}

/// 切换内嵌播放器全屏标记并同步主窗口全屏状态。
#[tauri::command]
pub async fn player_fullscreen(
    app: tauri::AppHandle,
    services: State<'_, Arc<Services>>,
    enabled: bool,
) -> ApiResult<PlayerStateDto> {
    let services = Arc::clone(services.inner());
    let state = run_blocking(move || services.player_fullscreen(enabled)).await?;
    if let Some(window) = app.get_webview_window("main") {
        window
            .set_fullscreen(enabled)
            .map_err(|err| AppError::Internal(format!("切换窗口全屏失败：{err}")))?;
    }
    Ok(state)
}

/// 读取独立播放器设置中心配置（播放器设置持久化在 app_settings）。
#[tauri::command]
pub async fn get_player_settings(services: State<'_, Arc<Services>>) -> ApiResult<PlayerSettings> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.get_player_settings()).await
}

/// 保存播放器设置并即时应用到内嵌播放器（返回需要重新初始化才生效的提示）。
#[tauri::command]
pub async fn save_player_settings(
    services: State<'_, Arc<Services>>,
    settings: PlayerSettings,
) -> ApiResult<PlayerSettingsUpdate> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.save_player_settings(settings)).await
}

/// 恢复播放器设置默认值。
#[tauri::command]
pub async fn reset_player_settings(
    services: State<'_, Arc<Services>>,
) -> ApiResult<PlayerSettingsUpdate> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.reset_player_settings()).await
}

/// 播放性能监控快照（FPS / 分辨率 / 编码 / 缓存）。
#[tauri::command]
pub async fn player_get_stats(services: State<'_, Arc<Services>>) -> ApiResult<PlayerStatsDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_get_stats()).await
}

/// 当前媒体文件的章节列表（进度条刻度与左上角 OSD 使用）。
#[tauri::command]
pub async fn player_get_chapters(
    services: State<'_, Arc<Services>>,
) -> ApiResult<Vec<PlayerChapterDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_get_chapters()).await
}

/// 截取当前播放文件在指定时间点的画面（JPEG data URL），用于进度条拖动预览。
#[tauri::command]
pub async fn player_preview_frame(
    services: State<'_, Arc<Services>>,
    time_seconds: f64,
    exact: bool,
) -> ApiResult<String> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.player_preview_frame(time_seconds, exact)).await
}

/// 扫描系统已安装字体列表（播放器设置中心「字幕字体」下拉选择）。
#[tauri::command]
pub async fn list_system_fonts() -> ApiResult<Vec<String>> {
    run_blocking(|| Ok(crate::player_settings::list_system_fonts())).await
}

/// 批量取已缓存的封面（data URL，key = itemId），并触发后台补齐缺失项。
#[tauri::command]
pub async fn item_covers(
    services: State<'_, Arc<Services>>,
    ids: Vec<String>,
) -> ApiResult<std::collections::HashMap<String, String>> {
    let services = Arc::clone(services.inner());
    let cached = {
        let services = Arc::clone(&services);
        let ids = ids.clone();
        run_blocking(move || services.item_covers_cached(&ids)).await?
    };
    // 缺封面的条目在后台慢慢补，界面先用缓存顶着。
    let missing: Vec<String> = ids
        .into_iter()
        .filter(|id| !cached.contains_key(id))
        .collect();
    if !missing.is_empty() {
        services.spawn_cover_prefetch(missing);
    }
    Ok(cached)
}

/// 条目封面（data URL）；未绑定或无封面时返回 null。
#[tauri::command]
pub async fn item_cover(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<Option<String>> {
    let services = Arc::clone(services.inner());
    services.item_cover(&item_id).await
}

#[tauri::command]
pub async fn list_progress(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<Vec<ProgressDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_progress(&item_id)).await
}

/// 手动校正进度。
#[tauri::command]
pub async fn set_progress(
    services: State<'_, Arc<Services>>,
    item_id: String,
    episode: u32,
    watched_seconds: u64,
) -> ApiResult<ProgressDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_progress(&item_id, episode, watched_seconds)).await
}

/// 保存本地视频自定义封面（base64 图片字节），返回新的封面 data URL。
#[tauri::command]
pub async fn set_item_cover_image(
    services: State<'_, Arc<Services>>,
    item_id: String,
    file_name: String,
    data: String,
) -> ApiResult<String> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_item_cover_image(&item_id, &file_name, &data)).await
}

/// Bangumi 剧集标题（封面模式卡片标题；未绑定/本地视频返回空数组）。
#[tauri::command]
pub async fn item_episode_titles(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<Vec<EpisodeTitleDto>> {
    let services = Arc::clone(services.inner());
    services.item_episode_titles(&item_id).await
}

/// 文件封面缩略图（JPEG data URL，首次生成后缓存）。
#[tauri::command]
pub async fn item_file_thumbnail(
    services: State<'_, Arc<Services>>,
    item_id: String,
    file_name: String,
) -> ApiResult<Option<String>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.item_file_thumbnail(&item_id, &file_name)).await
}

/// 读取已缓存的条目文件元数据（不触发探测）。
#[tauri::command]
pub async fn get_file_metadata(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<Vec<FileMetadataDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.get_file_metadata(&item_id)).await
}

/// 后台补齐条目内缺失/过期的文件元数据并返回全部缓存结果。
#[tauri::command]
pub async fn probe_item_files(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<Vec<FileMetadataDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.probe_item_files(&item_id)).await
}

/// 读取条目文件清单视图配置（表头显隐/顺序/排序）。
#[tauri::command]
pub async fn get_file_view_config(
    services: State<'_, Arc<Services>>,
) -> ApiResult<Option<serde_json::Value>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.get_file_view_config()).await
}

/// 保存条目文件清单视图配置到当前条目库。
#[tauri::command]
pub async fn save_file_view_config(
    services: State<'_, Arc<Services>>,
    config: serde_json::Value,
) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.save_file_view_config(&config)).await
}

/// 条目级自动连播开关（生效值；未显式设置时动画默认开、本地视频默认关）。
#[tauri::command]
pub async fn get_item_auto_next(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<bool> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.item_auto_next_enabled(&item_id)).await
}

/// 设置条目级自动连播开关（持久化在条目库中，只影响当前条目）。
#[tauri::command]
pub async fn set_item_auto_next(
    services: State<'_, Arc<Services>>,
    item_id: String,
    enabled: bool,
) -> ApiResult<bool> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_item_auto_next(&item_id, enabled)).await
}

/// 最近播放历史（每个条目每集一条，位置与完成状态取自进度）。
#[tauri::command]
pub async fn list_play_history(
    services: State<'_, Arc<Services>>,
    limit: Option<u32>,
) -> ApiResult<Vec<PlayHistoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_play_history(limit)).await
}

// ---- M3 同步 ----

/// 设置收藏状态 / 评分（落库并暂存到推送队列）。
#[tauri::command]
pub async fn set_collection(
    services: State<'_, Arc<Services>>,
    item_id: String,
    collection_status: Option<i64>,
    rating: Option<i64>,
) -> ApiResult<CollectionDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_collection(&item_id, collection_status, rating)).await
}

#[tauri::command]
pub async fn list_sync_queue(services: State<'_, Arc<Services>>) -> ApiResult<Vec<SyncQueueDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_sync_queue()).await
}

#[tauri::command]
pub async fn sync_stats(services: State<'_, Arc<Services>>) -> ApiResult<SyncStatsDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.sync_stats()).await
}

/// 手动触发推送。内部按限速逐条发送，故直接 await（不再套 spawn_blocking）。
#[tauri::command]
pub async fn push_pending(
    services: State<'_, Arc<Services>>,
    limit: Option<usize>,
) -> ApiResult<PushReportDto> {
    let services = Arc::clone(services.inner());
    services.push_pending(limit.unwrap_or(20)).await
}

/// 拉取所有已绑定条目的云端数据并与本地比较。
#[tauri::command]
pub async fn sync_pull(services: State<'_, Arc<Services>>) -> ApiResult<PullReportDto> {
    let services = Arc::clone(services.inner());
    services.pull_all().await
}

#[tauri::command]
pub async fn list_conflicts(services: State<'_, Arc<Services>>) -> ApiResult<Vec<ConflictDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_conflicts()).await
}

/// 批量裁决冲突；`choice` 为 `local` 或 `cloud`。
#[tauri::command]
pub async fn resolve_conflicts(
    services: State<'_, Arc<Services>>,
    conflict_ids: Vec<String>,
    choice: String,
) -> ApiResult<ResolveReportDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.resolve_conflicts(&conflict_ids, &choice)).await
}

/// 抓取并缓存条目元数据到可配置目录。
#[tauri::command]
pub async fn cache_metadata(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<MetadataCacheDto> {
    let services = Arc::clone(services.inner());
    services.cache_metadata(&item_id).await
}

// ---- Bangumi OAuth ----

#[tauri::command]
pub async fn bangumi_status(services: State<'_, Arc<Services>>) -> ApiResult<BangumiStatusDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.bangumi_status()).await
}

/// 保存 App ID / App Secret / 回调地址（三者全空则清除）。
#[tauri::command]
pub async fn save_bangumi_config(
    services: State<'_, Arc<Services>>,
    input: BangumiConfigInput,
) -> ApiResult<BangumiStatusDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.save_bangumi_config(&input)).await
}

/// 启动完整 OAuth 授权：打开浏览器并等待本地回调（最长 180 秒）。
#[tauri::command]
pub async fn bangumi_authorize(services: State<'_, Arc<Services>>) -> ApiResult<BangumiStatusDto> {
    let services = Arc::clone(services.inner());
    services.bangumi_authorize().await
}

#[tauri::command]
pub async fn bangumi_logout(services: State<'_, Arc<Services>>) -> ApiResult<BangumiStatusDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.bangumi_logout()).await
}

/// 兜底：粘贴浏览器回调地址（含 code）或授权码完成授权。
#[tauri::command]
pub async fn bangumi_complete_manual(
    services: State<'_, Arc<Services>>,
    callback: String,
) -> ApiResult<BangumiStatusDto> {
    let services = Arc::clone(services.inner());
    services.bangumi_complete_manual(&callback).await
}

/// 自动匹配未绑定条目：搜索 Bangumi → 绑定 → 缓存元数据 → 拉取云端。
#[tauri::command]
pub async fn auto_match(services: State<'_, Arc<Services>>) -> ApiResult<AutoMatchReportDto> {
    let services = Arc::clone(services.inner());
    services.auto_match_and_pull().await
}

/// 手动搜索 Bangumi 条目（详情页绑定用）；`keyword` 为空时用条目标题。
#[tauri::command]
pub async fn search_bangumi(
    services: State<'_, Arc<Services>>,
    item_id: String,
    keyword: Option<String>,
) -> ApiResult<Vec<SubjectSearchHitDto>> {
    let services = Arc::clone(services.inner());
    services.search_bangumi(&item_id, keyword).await
}

/// 立即拉取单个条目的云端收藏与进度。
#[tauri::command]
pub async fn pull_item_now(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<ItemSummaryDto> {
    let services = Arc::clone(services.inner());
    services.pull_item_now(&item_id).await
}

// ---- 同步队列（M5 迭代） ----

/// 丢弃一条待推送记录（只删本地队列）。
#[tauri::command]
pub async fn discard_sync_entry(services: State<'_, Arc<Services>>, id: String) -> ApiResult<bool> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.discard_sync_entry(&id)).await
}

// ---- 元数据缓存与日志目录（M5 迭代） ----

#[tauri::command]
pub async fn metadata_cache_stats(services: State<'_, Arc<Services>>) -> ApiResult<CacheStatsDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.metadata_cache_stats()).await
}

#[tauri::command]
pub async fn clear_metadata_cache(services: State<'_, Arc<Services>>) -> ApiResult<CacheClearDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.clear_metadata_cache()).await
}

/// 清理集号漂移留下的孤立进度，返回删除的行数。
#[tauri::command]
pub async fn cleanup_orphan_progress(services: State<'_, Arc<Services>>) -> ApiResult<usize> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.cleanup_orphan_progress()).await
}

#[tauri::command]
pub async fn open_log_dir(services: State<'_, Arc<Services>>) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.open_log_dir()).await
}

// ---- 拖入导入（M5 迭代） ----

/// 导入拖进窗口的目录 / zip：识别类型 → 剪切到对应根目录 → 重新扫描。
#[tauri::command]
pub async fn import_drop(
    services: State<'_, Arc<Services>>,
    paths: Vec<String>,
    root_id: Option<String>,
) -> ApiResult<ImportReportDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.import_drop(&paths, root_id.as_deref())).await
}

/// 拖入前的落点候选：识别出的类型与可选的资源目录（前端据此决定是否弹窗）。
#[tauri::command]
pub async fn import_targets(
    services: State<'_, Arc<Services>>,
    paths: Vec<String>,
) -> ApiResult<ImportTargetsDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.import_targets(&paths)).await
}

// ---- 搜索结果预览（M5 迭代） ----

/// 搜索结果右侧预览：条目概览、标签、关联条目与封面。
#[tauri::command]
pub async fn bangumi_subject_preview(
    services: State<'_, Arc<Services>>,
    subject_id: i64,
) -> ApiResult<SubjectPreviewDto> {
    let services = Arc::clone(services.inner());
    services.bangumi_subject_preview(subject_id).await
}

/// 当前应用版本（取自 `tauri.conf.json`，与安装包版本一致）。
#[tauri::command]
pub async fn app_version(app: tauri::AppHandle) -> ApiResult<String> {
    Ok(app.package_info().version.to_string())
}

/// 检查是否有新版本。只读 GitHub Release，不下载、不安装。
///
/// 当前版本取自 Tauri 的应用元数据（即 `tauri.conf.json` 的 version），
/// 避免与 workspace 里各 crate 的版本各说各话。
#[tauri::command]
pub async fn check_update(
    app: tauri::AppHandle,
    services: State<'_, Arc<Services>>,
) -> ApiResult<UpdateCheckDto> {
    let version = app.package_info().version.to_string();
    let handle = app.clone();
    let services = Arc::clone(services.inner());
    services.check_update(&handle, &version).await
}

/// 下载并安装更新。成功时进程会由安装器接管并重启，前端通常收不到返回值。
#[tauri::command]
pub async fn install_update(app: tauri::AppHandle) -> ApiResult<()> {
    crate::update::install(&app).await
}

/// 人工设置条目的成人内容标记（`unknown` / `safe` / `adult`）。
#[tauri::command]
pub async fn set_item_nsfw(
    services: State<'_, Arc<Services>>,
    id: String,
    state: String,
) -> ApiResult<ItemSummaryDto> {
    let services = Arc::clone(services.inner());
    let state = NsfwState::parse(&state);
    run_blocking(move || services.set_item_nsfw(&id, state)).await
}

/// 待人工裁定的条目（只有「未判定」的会返回）。
#[tauri::command]
pub async fn nsfw_candidates(services: State<'_, Arc<Services>>) -> ApiResult<Vec<ItemSummaryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.nsfw_candidates()).await
}

/// 设置页条目管理用：全部条目及其成人内容标记（不探测目录，不受隐藏开关影响）。
#[tauri::command]
pub async fn nsfw_items(services: State<'_, Arc<Services>>) -> ApiResult<Vec<ItemCandidateDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.nsfw_items()).await
}

/// 用已缓存的元数据重新判定成人内容，不联网。
#[tauri::command]
pub async fn rescan_nsfw(services: State<'_, Arc<Services>>) -> ApiResult<NsfwRescanDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.rescan_nsfw()).await
}

/// 用系统默认浏览器打开链接（只接受 http/https）。
#[tauri::command]
pub async fn open_external(services: State<'_, Arc<Services>>, url: String) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.open_external(&url)).await
}

// ---- 账号（M5 迭代） ----

/// 当前登录账号的资料（昵称、头像、ID）。
#[tauri::command]
pub async fn bangumi_account(services: State<'_, Arc<Services>>) -> ApiResult<AccountDto> {
    let services = Arc::clone(services.inner());
    services.bangumi_account().await
}

// ---- 批量操作（M5 迭代） ----

/// 批量刷新已绑定条目的元数据与收藏状态。
#[tauri::command]
pub async fn refresh_metadata_batch(
    services: State<'_, Arc<Services>>,
    ids: Vec<String>,
) -> ApiResult<BatchRefreshDto> {
    let services = Arc::clone(services.inner());
    services.refresh_metadata_batch(&ids).await
}

/// 批量移入回收站（永久删除必须逐条确认）。
#[tauri::command]
pub async fn trash_items(
    services: State<'_, Arc<Services>>,
    ids: Vec<String>,
) -> ApiResult<BatchDeleteDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.trash_items(&ids)).await
}

// ---- 资源定位（M5 迭代） ----

/// 在资源管理器里打开条目目录；传 file_name 时改为选中该文件。
#[tauri::command]
pub async fn open_in_explorer(
    services: State<'_, Arc<Services>>,
    item_id: String,
    file_name: Option<String>,
) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.open_in_explorer(&item_id, file_name.as_deref())).await
}

// ---- 日志（M5） ----

/// 前端就绪打点：脚本在 WebView 里跑通（含 CSP 生效后）才会调用一次。
#[tauri::command]
pub async fn ui_ready() -> ApiResult<()> {
    tracing::info!("界面已就绪");
    Ok(())
}

/// 日志目录与文件清单，供设置页展示与排查。
#[tauri::command]
pub async fn log_location(services: State<'_, Arc<Services>>) -> ApiResult<LogInfoDto> {
    let dir = services.log_dir();
    run_blocking(move || Ok(crate::logs::log_info(&dir))).await
}

// ---- 删除资源（M5） ----

/// 删除条目资源：`mode` 为 `trash`（默认回收站）或 `permanent`（需 confirm 等于条目标题）。
#[tauri::command]
pub async fn delete_item(
    services: State<'_, Arc<Services>>,
    id: String,
    mode: Option<String>,
    confirm: Option<String>,
) -> ApiResult<DeleteItemDto> {
    let mode = crate::delete::DeleteMode::parse(mode.as_deref().unwrap_or("trash"))
        .ok_or_else(|| AppError::Validation("删除方式只能是 trash 或 permanent".to_owned()))?;
    let services = Arc::clone(services.inner());
    run_blocking(move || services.delete_item(&id, mode, confirm.as_deref())).await
}

/// 清空条目记录（可按类型）。只删数据库，磁盘文件一概不碰。
#[tauri::command]
pub async fn clear_items(
    services: State<'_, Arc<Services>>,
    kind: Option<String>,
) -> ApiResult<usize> {
    let parsed = match kind.as_deref() {
        Some(value) => Some(ItemKind::parse(value)?),
        None => None,
    };
    let services = Arc::clone(services.inner());
    run_blocking(move || services.clear_items(parsed)).await
}

// ---- 插件（M4 阶段 1） ----
#[tauri::command]
pub async fn plugin_list(services: State<'_, Arc<Services>>) -> ApiResult<PluginOverviewDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_overview()).await
}

/// 登记一个插件目录（不复制文件）。
#[tauri::command]
pub async fn plugin_install(
    services: State<'_, Arc<Services>>,
    path: String,
) -> ApiResult<PluginOverviewDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_install(&path)).await
}

#[tauri::command]
pub async fn plugin_set_enabled(
    services: State<'_, Arc<Services>>,
    id: String,
    enabled: bool,
) -> ApiResult<PluginOverviewDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_set_enabled(&id, enabled)).await
}

#[tauri::command]
pub async fn plugin_uninstall(
    services: State<'_, Arc<Services>>,
    id: String,
) -> ApiResult<PluginOverviewDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_uninstall(&id)).await
}

// ---- UI 插件宿主 API（权限由后端校验） ----

/// 取 UI 插件入口源码；前端用 Blob URL 动态 import。
#[tauri::command]
pub async fn plugin_ui_entry(
    services: State<'_, Arc<Services>>,
    id: String,
) -> ApiResult<PluginEntryDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_ui_entry(&id)).await
}

#[tauri::command]
pub async fn plugin_read_items(
    services: State<'_, Arc<Services>>,
    id: String,
) -> ApiResult<Vec<ItemSummaryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_read_items(&id)).await
}

#[tauri::command]
pub async fn plugin_emit(
    services: State<'_, Arc<Services>>,
    id: String,
    name: String,
    payload: Option<serde_json::Value>,
) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || {
        services.plugin_emit(&id, &name, payload.unwrap_or(serde_json::Value::Null))
    })
    .await
}

#[tauri::command]
pub async fn plugin_ui_unloaded(services: State<'_, Arc<Services>>, id: String) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_ui_unloaded(&id)).await
}

// ---- 能力插件（WASM 沙箱） ----

/// 在沙箱里执行一次能力插件，`input` 原样作为 JSON 传给插件。
#[tauri::command]
pub async fn plugin_invoke(
    services: State<'_, Arc<Services>>,
    id: String,
    input: Option<serde_json::Value>,
) -> ApiResult<PluginInvocationDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.plugin_invoke(&id, input.unwrap_or(serde_json::Value::Null)))
        .await
}

/// 软件用到的全部目录（软件自身 / 资源根目录两类）。
#[tauri::command]
pub async fn app_folders(services: State<'_, Arc<Services>>) -> ApiResult<Vec<AppFolderDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.app_folders()).await
}

/// 用资源管理器打开目录。
#[tauri::command]
pub async fn open_folder(services: State<'_, Arc<Services>>, path: String) -> ApiResult<()> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.open_folder(&path)).await
}

/// 全局切换「隐藏成人内容」，条目库与分类页右上角的圆钮都用它。
#[tauri::command]
pub async fn set_hide_nsfw(
    services: State<'_, Arc<Services>>,
    hide: bool,
) -> ApiResult<SettingsDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_hide_nsfw(hide)).await
}

// ---- 用户自定义分类 ----

/// 全部分类（平铺，前端按 parentId 组树）。
#[tauri::command]
pub async fn list_categories(services: State<'_, Arc<Services>>) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_categories()).await
}

/// 新建分类；`parentId` 为空表示建在根层。返回最新分类列表。
#[tauri::command]
pub async fn create_category(
    services: State<'_, Arc<Services>>,
    name: String,
    parent_id: Option<String>,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.create_category(&name, parent_id.as_deref())).await
}

/// 探测资源根下的分类候选目录（每个根一棵树），供前端弹窗预览勾选。
#[tauri::command]
pub async fn detect_category_dirs(
    services: State<'_, Arc<Services>>,
) -> ApiResult<Vec<CategoryDirRootDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.detect_category_dirs()).await
}

/// 把勾选的目录批量建成分类，并把目录下已有条目归类。
#[tauri::command]
pub async fn import_category_dirs(
    services: State<'_, Arc<Services>>,
    items: Vec<CategoryImportItemDto>,
) -> ApiResult<CategoryImportResultDto> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.import_category_dirs(&items)).await
}

#[tauri::command]
pub async fn rename_category(
    services: State<'_, Arc<Services>>,
    id: String,
    name: String,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.rename_category(&id, &name)).await
}

/// 移动分类（拖拽改父级 / 排序）。
#[tauri::command]
pub async fn move_category(
    services: State<'_, Arc<Services>>,
    id: String,
    parent_id: Option<String>,
    sort_order: Option<i64>,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.move_category(&id, parent_id.as_deref(), sort_order)).await
}

#[tauri::command]
pub async fn move_category_beside(
    services: State<'_, Arc<Services>>,
    id: String,
    target_id: String,
    after: bool,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.move_category_beside(&id, &target_id, after)).await
}

#[tauri::command]
pub async fn swap_category_order(
    services: State<'_, Arc<Services>>,
    id: String,
    delta: i64,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.swap_category_order(&id, delta)).await
}

#[tauri::command]
pub async fn delete_category(
    services: State<'_, Arc<Services>>,
    id: String,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.delete_category(&id)).await
}

/// 批量归类（拖拽条目到分类、或多选后加入）。
#[tauri::command]
pub async fn assign_items_to_category(
    services: State<'_, Arc<Services>>,
    category_id: String,
    item_ids: Vec<String>,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.assign_items(&category_id, &item_ids)).await
}

#[tauri::command]
pub async fn unassign_items_from_category(
    services: State<'_, Arc<Services>>,
    category_id: String,
    item_ids: Vec<String>,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.unassign_items(&category_id, &item_ids)).await
}

/// 详情页用：整体替换某个条目的分类。
#[tauri::command]
pub async fn set_item_categories(
    services: State<'_, Arc<Services>>,
    item_id: String,
    category_ids: Vec<String>,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_item_categories(&item_id, &category_ids)).await
}

#[tauri::command]
pub async fn list_category_items(
    services: State<'_, Arc<Services>>,
    category_id: String,
) -> ApiResult<Vec<ItemCandidateDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_category_items(&category_id)).await
}

/// 分类内条目排序：插到目标条目的前面 / 后面。
#[tauri::command]
pub async fn move_category_item(
    services: State<'_, Arc<Services>>,
    category_id: String,
    item_id: String,
    target_id: String,
    after: bool,
) -> ApiResult<Vec<ItemCandidateDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.move_category_item(&category_id, &item_id, &target_id, after))
        .await
}

/// 待归类抽屉的候选条目（只查库、不探测目录）。
#[tauri::command]
pub async fn list_category_candidates(
    services: State<'_, Arc<Services>>,
    category_id: Option<String>,
) -> ApiResult<Vec<ItemCandidateDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_category_candidates(category_id.as_deref())).await
}

/// 没有归入任何分类的条目（分类页「未分类」节点）。
#[tauri::command]
pub async fn list_uncategorized_items(
    services: State<'_, Arc<Services>>,
) -> ApiResult<Vec<ItemCandidateDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.list_uncategorized_items()).await
}

/// 切换分类卡封面来源（title / carousel）。自定义图片走 `set_category_cover_image`。
#[tauri::command]
pub async fn set_category_cover(
    services: State<'_, Arc<Services>>,
    id: String,
    kind: String,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_category_cover(&id, &kind)).await
}

/// 保存用户选的封面图：`data` 为 base64（不含 data URL 前缀）。
#[tauri::command]
pub async fn set_category_cover_image(
    services: State<'_, Arc<Services>>,
    id: String,
    file_name: String,
    data: String,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.set_category_cover_image(&id, &file_name, &data)).await
}

/// 自定义封面的 data URL（键为分类 id）。
#[tauri::command]
pub async fn category_cover_images(
    services: State<'_, Arc<Services>>,
) -> ApiResult<std::collections::HashMap<String, String>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.category_cover_images()).await
}

/// 轮播用：每个分类子树里的条目 id（最多 limit 个）。
#[tauri::command]
pub async fn category_cover_preview(
    services: State<'_, Arc<Services>>,
    limit: Option<usize>,
) -> ApiResult<std::collections::HashMap<String, Vec<String>>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.category_cover_preview(limit.unwrap_or(5))).await
}

/// 某个条目所属的分类（详情页标签块）。
#[tauri::command]
pub async fn item_categories(
    services: State<'_, Arc<Services>>,
    item_id: String,
) -> ApiResult<Vec<CategoryDto>> {
    let services = Arc::clone(services.inner());
    run_blocking(move || services.item_categories(&item_id)).await
}
