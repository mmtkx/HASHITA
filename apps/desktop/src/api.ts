import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

export type ItemKind = 'anime' | 'game' | 'video';

export type NsfwState = 'unknown' | 'safe' | 'adult';

export interface MediaSummary {
  fileCount: number;
  episodeHint: string | null;
}

export interface MediaFile {
  name: string;
  sizeBytes: number;
  episode: number | null;
  /** 来源目录（相对条目目录），直属文件缺省。 */
  group?: string | null;
  /** 来自附属目录（SPs / 特典 / NCOP 等）：集号排在正片之后单独编组。 */
  special: boolean;
  /** 附属内容里的序号（1 起），展示成「特典 N」；进度键仍是 episode。 */
  specialIndex?: number | null;
}

export interface ItemSummary {
  id: string;
  kind: ItemKind;
  title: string;
  bangumiSubjectId: number | null;
  folderPath: string;
  createdAt: string;
  updatedAt: string;
  /** Bangumi 收藏状态 1-5，null 表示未设置。 */
  collectionStatus: number | null;
  /** Bangumi 评分 0-10，null 表示未评分。 */
  rating: number | null;
  collectionUpdatedAt: string | null;
  /** 成人内容标记：未判定 / 正常 / 成人。 */
  nsfw: NsfwState;
  /** 条目级自动连播生效值（动画默认开、本地视频默认关）。 */
  autoNext: boolean;
  media: MediaSummary;
}

export interface ItemDetail {
  item: ItemSummary;
  files: MediaFile[];
}

/** 条目文件媒体元数据（后台探测缓存，用于详情页文件清单列）。 */
export interface FileMetadata {
  fileName: string;
  sizeBytes: number;
  modifiedMs: number | null;
  durationMs: number | null;
  width: number | null;
  height: number | null;
  container: string | null;
  videoCodec: string | null;
  audioCodec: string | null;
  audioChannels: number | null;
  fps: number | null;
  lastWatchedAt: string | null;
  hasThumbnail: boolean;
}

/** 文件清单视图配置（每个条目库各自保存在 app_settings 中）。 */
export interface FileViewConfig {
  mode: 'list' | 'compact' | 'cover';
  columns: string[];
  hidden: string[];
  sort: { key: string; direction: 'asc' | 'desc' }[];
}

/** 保存本地视频自定义封面（data 为 base64，不含 data URL 前缀），返回新的封面 data URL。 */
export function setItemCoverImage(itemId: string, fileName: string, data: string): Promise<string> {
  return call<string>('set_item_cover_image', { itemId, fileName, data });
}

/** Bangumi 剧集标题（封面模式用）。 */
export interface EpisodeTitle {
  episode: number;
  title: string;
}

export function itemEpisodeTitles(itemId: string): Promise<EpisodeTitle[]> {
  return call<EpisodeTitle[]>('item_episode_titles', { itemId });
}

/** 文件封面缩略图（JPEG data URL；首次生成后缓存）。 */
export function itemFileThumbnail(itemId: string, fileName: string): Promise<string | null> {
  return call<string | null>('item_file_thumbnail', { itemId, fileName });
}

export function getFileMetadata(itemId: string): Promise<FileMetadata[]> {
  return call<FileMetadata[]>('get_file_metadata', { itemId });
}

/** 后台补齐缺失/过期的文件元数据并返回全部缓存结果。 */
export function probeItemFiles(itemId: string): Promise<FileMetadata[]> {
  return call<FileMetadata[]>('probe_item_files', { itemId });
}

export function getFileViewConfig(): Promise<FileViewConfig | null> {
  return call<FileViewConfig | null>('get_file_view_config');
}

export function saveFileViewConfig(config: FileViewConfig): Promise<void> {
  return call<void>('save_file_view_config', { config });
}

export interface ScanReport {
  kind: ItemKind;
  root: string;
  foldersSeen: number;
  created: number;
  updated: number;
  unchanged: number;
}

export interface ScanSummary {
  anime: ScanReport | null;
  game: ScanReport | null;
  video: ScanReport | null;
  totalCreated: number;
  totalUpdated: number;
  totalUnchanged: number;
  messages: string[];
}

/** 播放方式：内嵌 libmpv / 外部（或系统默认）播放器。 */
export type PlaybackMode = 'embedded' | 'external';

/** 一个资源根目录：扫描从它开始，拖入导入也落到它下面。路径本身就是标识。 */
export interface ResourceRoot {
  path: string;
  kind: 'anime' | 'game' | 'video';
  label: string;
}

export interface Settings {
  animeRoot: string | null;
  gameRoot: string | null;
  /** 全部资源根目录；设置页以这个列表为准。 */
  resourceRoots: ResourceRoot[];
  metadataCacheDir: string;
  defaultMetadataCacheDir: string;
  metadataCacheDirIsDefault: boolean;
  playerPath: string | null;
  /** 生效中的播放器参数模板，含 {file} 与 {seconds} 占位符。 */
  playerArgs: string;
  /** 播放方式：内嵌播放器 / 外部（系统默认）播放器。 */
  playbackMode: PlaybackMode;
  bangumiClientId: string | null;
  bangumiHasSecret: boolean;
  /** 当前构建内置了 Bangumi 应用：凭据不可见、不可修改。 */
  bangumiBuiltin: boolean;
  bangumiRedirectUri: string | null;
  bangumiProxy: string | null;
  bangumiDefaultRedirectUri: string;
  pluginsDir: string | null;
  defaultPluginsDir: string;
  /** 关闭主窗口时留驻托盘；关闭则直接退出进程。 */
  closeToTray: boolean;
  /** 是否隐藏成人内容条目。 */
  hideNsfw: boolean;
}

export interface SettingsInput {
  animeRoot: string | null;
  gameRoot: string | null;
  /** 多根目录列表；传了就以它为准，animeRoot/gameRoot 可置 null。 */
  resourceRoots?: ResourceRoot[] | null;
  metadataCacheDir: string | null;
  playerPath: string | null;
  playerArgs: string | null;
  /** 省略或 null 表示保留已保存的播放方式。 */
  playbackMode?: PlaybackMode | null;
  pluginsDir: string | null;
  closeToTray: boolean;
  hideNsfw: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
}

export interface DirListing {
  path: string | null;
  parent: string | null;
  entries: DirEntry[];
}

export interface FileEntry {
  name: string;
  path: string;
  sizeBytes: number;
}

/** .gamelauncher.json 的前端视图。 */
export interface GameBinding {
  exePath: string;
  resolvedExePath: string;
  exeExists: boolean;
  args: string[];
  workingDir: string;
  lastLaunchedAt: string | null;
  lastPid: number | null;
}

export interface GameStatus {
  runningPid: number | null;
  binding: GameBinding | null;
}

export interface RunningGame {
  itemId: string;
  title: string;
  pid: number;
  exePath: string;
  startedAt: string;
}

export interface ActiveSession {
  itemId: string;
  episode: number;
  fileName: string;
  pid: number;
  startedAt: string;
  /** 当前播放位置（秒）：能读到播放器上报时为真实值。 */
  positionSeconds: number;
  startSeconds: number;
}

export interface PlayingSession {
  itemId: string;
  episode: number;
  fileName: string;
  uri: string;
  pid: number;
  startedAt: string;
  /** 本次会话的续播起点（秒）。 */
  startSeconds: number;
  /** 起点是否真的生效；false 表示播放器不支持跳转，实际从头播放。 */
  resumeApplied: boolean;
}

export interface ProgressRow {
  episode: number;
  watchedSeconds: number;
  source: string;
  updatedAt: string;
  /** 是否已播放到结尾；已完成的一集下次从头重播。 */
  completed: boolean;
}

export interface AppEventEnvelope {
  topic: string;
  payload: Record<string, unknown>;
  emittedAt: string;
}

/** 后端 AppError 的序列化形态。 */
interface AppErrorPayload {
  code: string;
  message: string;
}

export class ApiError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

function isAppErrorPayload(value: unknown): value is AppErrorPayload {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { code?: unknown; message?: unknown };
  return typeof candidate.code === 'string' && typeof candidate.message === 'string';
}

function normalizeError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (isAppErrorPayload(error)) return new ApiError(error.code, error.message);
  if (typeof error === 'string') return new ApiError('unknown', error);
  if (error instanceof Error) return new ApiError('unknown', error.message);
  return new ApiError('unknown', '未知错误');
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    throw normalizeError(error);
  }
}

export interface AppFolder {
  key: string;
  label: string;
  path: string;
  /** app（软件自身用） / resource（资源根目录）。 */
  kind: 'app' | 'resource';
  exists: boolean;
}

/** 软件用到的全部目录（软件自身 + 资源根目录）。 */
export function appFolders(): Promise<AppFolder[]> {
  return call<AppFolder[]>('app_folders');
}

/** 用资源管理器打开目录。 */
export function openFolder(path: string): Promise<void> {
  return call<void>('open_folder', { path });
}

/**
 * 全局切换「隐藏成人内容」：条目库与分类页右上角的圆钮。
 * 与设置页的开关共用同一个键，返回最新设置。
 */
export function setHideNsfw(hide: boolean): Promise<Settings> {
  return call<Settings>('set_hide_nsfw', { hide });
}

export function getSettings(): Promise<Settings> {
  return call<Settings>('get_settings');
}

export function saveSettings(input: SettingsInput): Promise<Settings> {
  return call<Settings>('save_settings', { input });
}

/** 清理配置里已不存在的资源目录（只改配置，不删文件）；返回被移除的路径。 */
export function pruneResourceRoots(): Promise<string[]> {
  return call<string[]>('prune_resource_roots');
}

export function scanLibrary(): Promise<ScanSummary> {
  return call<ScanSummary>('scan_library');
}

export function listItems(kind: ItemKind | null): Promise<ItemSummary[]> {
  return call<ItemSummary[]>('list_items', { kind });
}

export function getItemAutoNext(itemId: string): Promise<boolean> {
  return call<boolean>('get_item_auto_next', { itemId });
}

/** 设置当前条目的自动连播开关（持久化在条目库中，只影响该条目）。 */
export function setItemAutoNext(itemId: string, enabled: boolean): Promise<boolean> {
  return call<boolean>('set_item_auto_next', { itemId, enabled });
}

export function getItem(id: string): Promise<ItemDetail> {
  return call<ItemDetail>('get_item', { id });
}

export function bindBangumiSubject(itemId: string, subjectId: number | null): Promise<ItemSummary> {
  return call<ItemSummary>('bind_bangumi_subject', { itemId, subjectId });
}

export function listSubdirs(path: string | null): Promise<DirListing> {
  return call<DirListing>('list_subdirs', { path });
}

export function listExeFiles(path: string): Promise<FileEntry[]> {
  return call<FileEntry[]>('list_exe_files', { path });
}

export function gameStatus(itemId: string): Promise<GameStatus> {
  return call<GameStatus>('game_status', { itemId });
}

export function setGameBinding(itemId: string, exePath: string): Promise<GameStatus> {
  return call<GameStatus>('set_game_binding', { itemId, exePath });
}

export function startGame(itemId: string): Promise<RunningGame> {
  return call<RunningGame>('start_game', { itemId });
}

export function runningGames(): Promise<RunningGame[]> {
  return call<RunningGame[]>('running_games');
}

export function activeSessions(): Promise<ActiveSession[]> {
  return call<ActiveSession[]>('active_sessions');
}

export function playEpisode(itemId: string, fileName: string): Promise<PlayingSession> {
  return call<PlayingSession>('play_episode', { itemId, fileName });
}

/** 播放指定集之后的下一集；已是最后一集时返回 null。 */
export function playNextEpisode(itemId: string, episode: number): Promise<PlayingSession | null> {
  return call<PlayingSession | null>('play_next_episode', { itemId, episode });
}

// ---- 统一播放器命令（阶段三：内嵌 libmpv / 外部播放器兼容） ----

export type PlayerTrackKind = 'video' | 'audio' | 'subtitle' | 'unknown';

export interface PlayerTrack {
  id: number;
  kind: PlayerTrackKind;
  title: string | null;
  lang: string | null;
  codec: string | null;
  selected: boolean;
  default: boolean;
  forced: boolean;
  external: boolean;
  externalFileName: string | null;
}

export interface PlayerState {
  mode: PlaybackMode;
  active: boolean;
  /** idle / opening / playing / paused / stopped / ended / error。 */
  status: string;
  itemId: string | null;
  episode: number | null;
  fileName: string | null;
  positionSeconds: number | null;
  durationSeconds: number | null;
  paused: boolean;
  volume: number;
  muted: boolean;
  speed: number;
  fullscreen: boolean;
  audioTrackId: number | null;
  subtitleTrackId: number | null;
  videoTrackId: number | null;
  hwdec: string | null;
  error: string | null;
  tracks: PlayerTrack[];
}

export function playerOpen(itemId: string, fileName: string): Promise<PlayingSession> {
  return call<PlayingSession>('player_open', { itemId, fileName });
}

export function playerPlay(): Promise<PlayerState> {
  return call<PlayerState>('player_play');
}

export function playerPause(): Promise<PlayerState> {
  return call<PlayerState>('player_pause');
}

export function playerStop(): Promise<PlayerState> {
  return call<PlayerState>('player_stop');
}

/** 关闭播放器后启动空闲释放计时；期间重新开始内嵌播放会自动取消释放。 */
export function playerScheduleRelease(): Promise<void> {
  return call<void>('player_schedule_release');
}

/** 拖动进度条期间实时跳转主画面（只 seek 引擎，不写进度；松手后仍走 playerSeek）。 */
export function playerScrub(seconds: number): Promise<void> {
  return call<void>('player_scrub', { seconds });
}

export function playerSeek(seconds: number): Promise<PlayerState> {
  return call<PlayerState>('player_seek', { seconds });
}

export function playerSetVolume(volume: number): Promise<PlayerState> {
  return call<PlayerState>('player_set_volume', { volume });
}

export function playerSetMute(muted: boolean): Promise<PlayerState> {
  return call<PlayerState>('player_set_mute', { muted });
}

export function playerSetSpeed(speed: number): Promise<PlayerState> {
  return call<PlayerState>('player_set_speed', { speed });
}

export function playerGetState(): Promise<PlayerState> {
  return call<PlayerState>('player_get_state');
}

export function playerGetTracks(): Promise<PlayerTrack[]> {
  return call<PlayerTrack[]>('player_get_tracks');
}

export function playerSelectTrack(
  kind: 'audio' | 'subtitle' | 'video',
  trackId: number | null,
): Promise<PlayerState> {
  return call<PlayerState>('player_select_track', { kind, trackId });
}

export function playerAddSubtitle(path: string): Promise<PlayerState> {
  return call<PlayerState>('player_add_subtitle', { path });
}

export function playerNext(
  itemId?: string | null,
  episode?: number | null,
): Promise<PlayingSession | null> {
  return call<PlayingSession | null>('player_next', {
    itemId: itemId ?? null,
    episode: episode ?? null,
  });
}

export function playerPrevious(
  itemId?: string | null,
  episode?: number | null,
): Promise<PlayingSession | null> {
  return call<PlayingSession | null>('player_previous', {
    itemId: itemId ?? null,
    episode: episode ?? null,
  });
}

export function playerFullscreen(enabled: boolean): Promise<PlayerState> {
  return call<PlayerState>('player_fullscreen', { enabled });
}

/** 锁定 / 解除主窗口宽高比（fillMode=lock-aspect 时由播放页调用）。 */
export function playerSetAspectLock(ratio: number | null): Promise<void> {
  return call<void>('player_set_aspect_lock', { ratio });
}

export type PlayerQualityPreset = 'standard' | 'high' | 'performance' | 'custom';
export type PlayerScaleAlgorithm =
  | 'bilinear'
  | 'bicubic'
  | 'lanczos'
  | 'spline36'
  | 'mitchell'
  | 'catmull_rom'
  | 'ewa_lanczos'
  | 'ewa_lanczossharp';
export type PlayerSubtitlePosition = 'bottom' | 'center' | 'top';
export type PlayerHwdecMode = 'auto-safe' | 'd3d11va' | 'no';

export type PlayerFillMode = 'contain' | 'cover' | 'lock-aspect';

export interface PlayerSettings {
  qualityPreset: PlayerQualityPreset;
  scale: PlayerScaleAlgorithm;
  deband: boolean;
  fillMode: PlayerFillMode;
  colorManagement: 'auto' | 'limited' | 'full';
  hdr: 'auto' | 'off';
  toneMapping: 'auto' | 'bt.2390' | 'hable' | 'mobius' | 'reinhard' | 'clip';
  hwdec: PlayerHwdecMode;
  subtitleFont: string;
  subtitleFontSize: number;
  subtitleColor: string;
  subtitlePosition: PlayerSubtitlePosition;
  audioLanguage: 'auto' | 'jpn' | 'chi' | 'eng';
  defaultVolume: number;
  audioOutput: 'auto' | 'wasapi';
  defaultSpeed: number;
  resumePlayback: boolean;
  gpuShaderCache: boolean;
  gpuDumbMode: boolean;
  framedrop: 'no' | 'vo' | 'decoder';
  demuxerMaxMb: number;
  cacheSecs: number;
  showPerfMonitor: boolean;
  extraArgs: string;
}

export interface PlayerSettingsUpdate {
  settings: PlayerSettings;
  /** 需要重新初始化 / 重新打开视频 / 重启应用才能完全生效的提示。 */
  hints: string[];
}

export interface PlayerChapter {
  title: string;
  timeSeconds: number;
}

export interface PlayerStats {
  fps: number | null;
  containerFps: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  aspect: number | null;
  pixelFormat: string | null;
  hwdec: string | null;
  cacheSpeedBytes: number | null;
  cacheDurationSeconds: number | null;
}

export function getPlayerSettings(): Promise<PlayerSettings> {
  return call<PlayerSettings>('get_player_settings');
}

export function savePlayerSettings(settings: PlayerSettings): Promise<PlayerSettingsUpdate> {
  return call<PlayerSettingsUpdate>('save_player_settings', { settings });
}

export function resetPlayerSettings(): Promise<PlayerSettingsUpdate> {
  return call<PlayerSettingsUpdate>('reset_player_settings');
}

export function playerGetStats(): Promise<PlayerStats> {
  return call<PlayerStats>('player_get_stats');
}

/** 当前媒体文件的章节列表（无章节返回空数组）。 */
export function playerGetChapters(): Promise<PlayerChapter[]> {
  return call<PlayerChapter[]>('player_get_chapters');
}

/**
 * 截取当前播放文件在指定时间点的画面（JPEG data URL），用于进度条拖动预览。
 * exact=false 时跳到最近关键帧（快速预览），exact=true 时精确解码到目标时间。
 */
export function playerPreviewFrame(timeSeconds: number, exact: boolean): Promise<string> {
  return call<string>('player_preview_frame', { timeSeconds, exact });
}

export function listSystemFonts(): Promise<string[]> {
  return call<string[]>('list_system_fonts');
}

/** 批量取已缓存的封面（key = itemId）；缺的会在后台补齐并发事件。 */
export function itemCovers(ids: string[]): Promise<Record<string, string>> {
  return call<Record<string, string>>('item_covers', { ids });
}

/** 条目封面（data URL）；未绑定 Bangumi 或没有封面时返回 null。 */
export function itemCover(itemId: string): Promise<string | null> {
  return call<string | null>('item_cover', { itemId });
}

export function listProgress(itemId: string): Promise<ProgressRow[]> {
  return call<ProgressRow[]>('list_progress', { itemId });
}

export function setProgress(
  itemId: string,
  episode: number,
  watchedSeconds: number,
): Promise<ProgressRow> {
  return call<ProgressRow>('set_progress', { itemId, episode, watchedSeconds });
}

export interface PlayHistoryRow {
  itemId: string;
  itemTitle: string;
  itemKind: ItemKind;
  episode: number;
  fileName: string;
  special: boolean;
  specialIndex: number | null;
  /** `watching`（观看中）或 `watched`（已看完）。 */
  status: 'watching' | 'watched';
  watchedSeconds: number;
  completed: boolean;
  startedAt: string;
  updatedAt: string;
}

/** 最近播放历史（每个条目每集一条，按最近播放时间倒序）。 */
export function listPlayHistory(limit?: number): Promise<PlayHistoryRow[]> {
  return call<PlayHistoryRow[]>('list_play_history', { limit: limit ?? null });
}

// ---- M3 同步 ----

/** 收藏状态 / 评分。 */
export interface CollectionInfo {
  itemId: string;
  collectionStatus: number | null;
  rating: number | null;
  collectionUpdatedAt: string | null;
}

/** 同步队列一项。 */
export interface SyncQueueItem {
  id: string;
  itemId: string | null;
  itemTitle: string | null;
  op: string;
  status: 'pending' | 'sending' | 'failed' | 'done';
  attempts: number;
  nextRetryAt: string | null;
  createdAt: string;
}

export interface SyncStats {
  authorized: boolean;
  pending: number;
  failed: number;
  done: number;
  unresolvedConflicts: number;
}

/** 冲突一项；field 形如 collection_status / rating / progress:5。 */
export interface ConflictItem {
  id: string;
  itemId: string | null;
  itemTitle: string | null;
  field: string;
  localValue: string | null;
  cloudValue: string | null;
  localTs: string | null;
  cloudTs: string | null;
}

export interface PushReport {
  attempted: number;
  succeeded: number;
  failed: number;
}

export interface PullReport {
  scannedItems: number;
  conflicts: number;
  importedCollection: number;
  importedProgress: number;
  messages: string[];
}

export interface ResolveReport {
  resolved: number;
}

export interface MetadataCacheResult {
  subjectId: number;
  cachedPath: string;
}

/** 扫描后自动匹配与首次拉取的结果。 */
export interface AutoMatchReport {
  unboundScanned: number;
  bound: number;
  metadataCached: number;
  pulled: number;
  conflicts: number;
  /** 未能自动绑定的条目及原因。 */
  unmatched: string[];
  messages: string[];
}

export function autoMatch(): Promise<AutoMatchReport> {
  return call<AutoMatchReport>('auto_match');
}

/** Bangumi 搜索结果的一项（手动绑定用）。 */
export interface SubjectSearchHit {
  id: number;
  name: string;
  nameCn: string | null;
  score: number | null;
}

export function searchBangumi(itemId: string, keyword?: string): Promise<SubjectSearchHit[]> {
  return call<SubjectSearchHit[]>('search_bangumi', { itemId, keyword: keyword ?? null });
}

// ---- 插件（M4 阶段 1） ----

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  kind: string;
  apiVersion: string;
  enabled: boolean;
  installed: boolean;
  manifestPath: string;
  dir: string;
  permissions: string[];
  capabilities: string[];
  mount: string | null;
  error: string | null;
}

export interface PluginOverview {
  root: string;
  plugins: PluginInfo[];
}

export function pluginList(): Promise<PluginOverview> {
  return call<PluginOverview>('plugin_list');
}

export function pluginInstall(path: string): Promise<PluginOverview> {
  return call<PluginOverview>('plugin_install', { path });
}

export function pluginSetEnabled(id: string, enabled: boolean): Promise<PluginOverview> {
  return call<PluginOverview>('plugin_set_enabled', { id, enabled });
}

export function pluginUninstall(id: string): Promise<PluginOverview> {
  return call<PluginOverview>('plugin_uninstall', { id });
}

/** UI 插件入口源码。 */
export interface PluginEntry {
  id: string;
  apiVersion: string;
  mount: string;
  source: string;
}

export function pluginUiEntry(id: string): Promise<PluginEntry> {
  return call<PluginEntry>('plugin_ui_entry', { id });
}

export function pluginReadItems(id: string): Promise<ItemSummary[]> {
  return call<ItemSummary[]>('plugin_read_items', { id });
}

export function pluginEmit(id: string, name: string, payload?: unknown): Promise<void> {
  return call<void>('plugin_emit', { id, name, payload: payload ?? null });
}

export function pluginUiUnloaded(id: string): Promise<void> {
  return call<void>('plugin_ui_unloaded', { id });
}

/** 能力插件一次执行的结果。 */
export interface PluginInvocation {
  id: string;
  output: unknown;
  logs: string[];
  durationMs: number;
  fuelUsed: number;
}

/** 在 WASM 沙箱里执行能力插件；input 必须是可 JSON 序列化的值。 */
export function pluginInvoke(id: string, input: unknown): Promise<PluginInvocation> {
  return call<PluginInvocation>('plugin_invoke', { id, input: input ?? null });
}

/** 删除资源的执行结果。 */
export interface DeleteReport {
  itemId: string;
  title: string;
  /** `trash` 或 `permanent`。 */
  mode: string;
  folderPath: string;
  filesRemoved: boolean;
}

/**
 * 删除条目资源：默认移入回收站；`permanent` 必须传与条目标题一致的 confirm。
 */
export function deleteItem(
  id: string,
  mode: 'trash' | 'permanent',
  confirm?: string,
): Promise<DeleteReport> {
  return call<DeleteReport>('delete_item', { id, mode, confirm: confirm ?? null });
}

/** 批量刷新元数据的结果。 */
export interface BatchRefreshResult {
  refreshed: number;
  skipped: number;
  failed: number;
  messages: string[];
}

/** 批量刷新已绑定条目的元数据（未绑定的会被跳过）。 */
export function refreshMetadataBatch(ids: string[]): Promise<BatchRefreshResult> {
  return call<BatchRefreshResult>('refresh_metadata_batch', { ids });
}

/** 批量移入回收站的结果。 */
export interface BatchDeleteResult {
  deleted: number;
  failed: number;
  messages: string[];
}

/** 批量移入回收站；永久删除只能逐条确认。 */
export function trashItems(ids: string[]): Promise<BatchDeleteResult> {
  return call<BatchDeleteResult>('trash_items', { ids });
}

/** 在资源管理器里打开条目目录；传 fileName 时改为选中该文件。 */
export function openInExplorer(itemId: string, fileName?: string): Promise<void> {
  return call<void>('open_in_explorer', { itemId, fileName: fileName ?? null });
}

/** 日志目录与文件清单（设置页展示）。 */
export interface LogFile {
  name: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface LogLocation {
  dir: string;
  currentFile: string;
  maxBytes: number;
  keepFiles: number;
  files: LogFile[];
}

export function logLocation(): Promise<LogLocation> {
  return call<LogLocation>('log_location');
}

/** 拖入导入成功的一项。 */
export interface ImportedItem {
  source: string;
  target: string;
  name: string;
  kind: ItemKind;
}

export interface ImportReport {
  imported: ImportedItem[];
  failed: string[];
  skipped: string[];
}

/** 导入拖进窗口的目录 / zip；返回逐项结果。 */
/** 拖入前的落点候选：识别出的类型 + 可选资源目录。 */
export interface ImportTargets {
  kind: 'anime' | 'game' | 'video' | null;
  roots: ResourceRoot[];
}

export function importTargets(paths: string[]): Promise<ImportTargets> {
  return call<ImportTargets>('import_targets', { paths });
}

/** `rootId` 为目标根目录路径；省略时后端取同类型的第一条。 */
export function importDrop(paths: string[], rootId?: string | null): Promise<ImportReport> {
  return call<ImportReport>('import_drop', { paths, rootId: rootId ?? null });
}

/** 搜索结果的条目概览（右侧预览面板）。 */
export interface SubjectPreviewTag {
  name: string;
  count: number;
}

export interface SubjectPreviewRelated {
  id: number;
  name: string;
  nameCn: string;
  relation: string;
  subjectType: number;
}

export interface SubjectPreview {
  id: number;
  name: string;
  nameCn: string;
  summary: string;
  subjectType: number;
  date: string | null;
  eps: number | null;
  score: number | null;
  rank: number | null;
  ratingTotal: number;
  tags: SubjectPreviewTag[];
  related: SubjectPreviewRelated[];
  cover: string | null;
  url: string;
}

/** 取某个 Bangumi 条目的概览（含封面、标签、关联条目）。 */
export function bangumiSubjectPreview(subjectId: number): Promise<SubjectPreview> {
  return call<SubjectPreview>('bangumi_subject_preview', { subjectId });
}

/** 用系统默认浏览器打开链接。 */
export function openExternal(url: string): Promise<void> {
  return call<void>('open_external', { url });
}

/** 当前登录的 Bangumi 账号。 */
export interface AccountInfo {
  authorized: boolean;
  id: number | null;
  username: string | null;
  nickname: string | null;
  avatarUrl: string | null;
  expiresAt: string | null;
  /** 有 token 但本次没连上 Bangumi（断网 / 未开代理），资料来自上次缓存。 */
  offline: boolean;
}

export function bangumiAccount(): Promise<AccountInfo> {
  return call<AccountInfo>('bangumi_account');
}

/** 丢弃一条待推送记录（只删本地队列）。 */
export function discardSyncEntry(id: string): Promise<boolean> {
  return call<boolean>('discard_sync_entry', { id });
}

/** 立即拉取单个条目的云端收藏与进度。 */
export function pullItemNow(itemId: string): Promise<ItemSummary> {
  return call<ItemSummary>('pull_item_now', { itemId });
}

/** 元数据缓存占用。 */
export interface CacheStats {
  dir: string;
  subjectDirs: number;
  fileCount: number;
  totalBytes: number;
}

export function metadataCacheStats(): Promise<CacheStats> {
  return call<CacheStats>('metadata_cache_stats');
}

export interface CacheClearResult {
  removedDirs: number;
  freedBytes: number;
}

export function clearMetadataCache(): Promise<CacheClearResult> {
  return call<CacheClearResult>('clear_metadata_cache');
}

/** 清理集号漂移留下的孤立进度，返回删除的行数。 */
export function cleanupOrphanProgress(): Promise<number> {
  return call<number>('cleanup_orphan_progress');
}

/**
 * 清空条目记录（可按类型）。
 *
 * 只删数据库里的条目信息（进度、绑定、同步队列、冲突一并级联清理），
 * **不会动磁盘上的任何文件**。返回删除的条目数。
 */
export function clearItems(kind?: ItemKind | null): Promise<number> {
  return call<number>('clear_items', { kind: kind ?? null });
}

/** 打开日志目录（资源管理器）。 */
export function openLogDir(): Promise<void> {
  return call<void>('open_log_dir');
}

/** 前端就绪打点：脚本能跑通就会调用一次，便于从日志判断是否白屏。 */
export function uiReady(): Promise<void> {
  return call<void>('ui_ready');
}

export function setCollection(
  itemId: string,
  collectionStatus: number | null,
  rating: number | null,
): Promise<CollectionInfo> {
  return call<CollectionInfo>('set_collection', { itemId, collectionStatus, rating });
}

export function listSyncQueue(): Promise<SyncQueueItem[]> {
  return call<SyncQueueItem[]>('list_sync_queue');
}

export function syncStats(): Promise<SyncStats> {
  return call<SyncStats>('sync_stats');
}

export function pushPending(limit?: number): Promise<PushReport> {
  return call<PushReport>('push_pending', { limit });
}

export function syncPull(): Promise<PullReport> {
  return call<PullReport>('sync_pull');
}

export function listConflicts(): Promise<ConflictItem[]> {
  return call<ConflictItem[]>('list_conflicts');
}

export function resolveConflicts(
  conflictIds: string[],
  choice: 'local' | 'cloud',
): Promise<ResolveReport> {
  return call<ResolveReport>('resolve_conflicts', { conflictIds, choice });
}

export function cacheMetadata(itemId: string): Promise<MetadataCacheResult> {
  return call<MetadataCacheResult>('cache_metadata', { itemId });
}

// ---- Bangumi OAuth ----

export interface BangumiStatus {
  authorized: boolean;
  expiresAt: string | null;
  hasCredentials: boolean;
  clientId: string | null;
  redirectUri: string | null;
  /** 凭据来自软件内置应用（用户没有填写自己的）。 */
  usingBuiltinApp: boolean;
}

export interface BangumiConfigInput {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** 形如 http://127.0.0.1:7890；留空则自动探测系统代理。 */
  proxy: string;
}

export function bangumiStatus(): Promise<BangumiStatus> {
  return call<BangumiStatus>('bangumi_status');
}

export function saveBangumiConfig(input: BangumiConfigInput): Promise<BangumiStatus> {
  return call<BangumiStatus>('save_bangumi_config', { input });
}

/** 打开浏览器完成授权，最长等待 180 秒的回调。 */
export function bangumiAuthorize(): Promise<BangumiStatus> {
  return call<BangumiStatus>('bangumi_authorize');
}

export function bangumiLogout(): Promise<BangumiStatus> {
  return call<BangumiStatus>('bangumi_logout');
}

/** 兜底：粘贴浏览器回调地址（含 code）或授权码完成授权。 */
export function bangumiCompleteManual(callback: string): Promise<BangumiStatus> {
  return call<BangumiStatus>('bangumi_complete_manual', { callback });
}

/** 主干道事件通道，主题在信封的 topic 字段里。 */
export const EVENT_CHANNEL = 'hashita://event';

export async function subscribeAppEvents(
  handler: (envelope: AppEventEnvelope) => void,
): Promise<() => void> {
  return listen<AppEventEnvelope>(EVENT_CHANNEL, (event) => {
    handler(event.payload);
  });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[index]}`;
}

// ---- 检查更新 ----

export interface UpdateCheck {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  /** 发布页地址，交给系统浏览器打开。 */
  releaseUrl: string;
  notes: string | null;
  publishedAt: string | null;
  /** 可直接下载安装（更新包带签名）；为 false 时只能打开发布页手动下载。 */
  autoInstall: boolean;
}

export interface UpdateProgress {
  downloaded: number;
  total: number | null;
}

// ---- 成人内容标记 ----

export interface NsfwRescan {
  adult: number;
  safe: number;
  skipped: number;
  unmatched: number;
}

/** 人工设置条目的成人内容标记。 */
export function setItemNsfw(id: string, state: NsfwState): Promise<ItemSummary> {
  return call<ItemSummary>('set_item_nsfw', { id, state });
}

/** 待人工裁定的条目（只有未判定的会返回）。 */
export function nsfwCandidates(): Promise<ItemSummary[]> {
  return call<ItemSummary[]>('nsfw_candidates');
}

/** 全部条目及其成人内容标记（设置页「条目管理」用，只查库、不受隐藏开关影响）。 */
export function nsfwItems(): Promise<ItemCandidate[]> {
  return call<ItemCandidate[]>('nsfw_items');
}

/** 用已缓存的元数据重新判定成人内容，不联网。 */
export function rescanNsfw(): Promise<NsfwRescan> {
  return call<NsfwRescan>('rescan_nsfw');
}

/** 当前应用版本（来自 tauri.conf.json）。 */
export function appVersion(): Promise<string> {
  return call<string>('app_version');
}

/** 查询是否有新版本。优先走官方更新器（可安装），失败退回发布页检查。 */
export function checkUpdate(): Promise<UpdateCheck> {
  return call<UpdateCheck>('check_update');
}

/**
 * 下载并安装更新（需更新包带签名）。
 * Windows 上安装器启动后进程会自行退出并重启，这个 Promise 通常不会返回。
 */
export function installUpdate(): Promise<void> {
  return call<void>('install_update');
}

/** 订阅更新下载进度（独立事件通道，不走主事件总线）。 */
export async function subscribeUpdateProgress(
  handler: (progress: UpdateProgress) => void,
): Promise<() => void> {
  return listen<UpdateProgress>('update:progress', (event) => handler(event.payload));
}

/** 秒数转 mm:ss / h:mm:ss，用于进度展示。 */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

// ---- 用户自定义分类 ----

export interface Category {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  /** 根为 1，后端算好，前端不用递归推导。 */
  depth: number;
  /** 直接挂在该分类下的条目数（不含子分类）。 */
  itemCount: number;
  /** 封面来源：title（黑底名称）/ image（本地图片）/ carousel（轮播子树条目封面）。 */
  coverKind: 'title' | 'image' | 'carousel';
  /** 自定义封面文件是否存在（只有 image 类可能为 true）。 */
  hasCover: boolean;
}

/** 目录 → 分类：一个候选目录节点。 */
export interface CategoryDirNode {
  name: string;
  path: string;
  /** 相对资源根目录的层级，根下第一层为 1。 */
  depth: number;
  /** 名字像「10月新番」，前端默认勾选。 */
  suggested: boolean;
  /** 已到分类层数上限，更深的子目录没有展开。 */
  truncated: boolean;
  itemCount: number;
  children: CategoryDirNode[];
}

export interface CategoryDirRoot {
  rootPath: string;
  rootLabel: string;
  kind: 'anime' | 'game' | 'video';
  /** 根目录本身作为一级分类节点（depth 为 1）。 */
  node: CategoryDirNode;
}

export interface CategoryImportItem {
  path: string;
  name: string;
  parentPath: string | null;
}

export interface CategoryImportResult {
  categories: number;
  linked: number;
  messages: string[];
}

export function detectCategoryDirs(): Promise<CategoryDirRoot[]> {
  return call<CategoryDirRoot[]>('detect_category_dirs');
}

export function importCategoryDirs(items: CategoryImportItem[]): Promise<CategoryImportResult> {
  return call<CategoryImportResult>('import_category_dirs', { items });
}

export function listCategories(): Promise<Category[]> {
  return call<Category[]>('list_categories');
}

/** 新建分类；`parentId` 为 null 表示建在根层。所有写操作都返回最新分类列表。 */
export function createCategory(name: string, parentId: string | null): Promise<Category[]> {
  return call<Category[]>('create_category', { name, parentId });
}

export function renameCategory(id: string, name: string): Promise<Category[]> {
  return call<Category[]>('rename_category', { id, name });
}

export function moveCategory(
  id: string,
  parentId: string | null,
  sortOrder: number | null,
): Promise<Category[]> {
  return call<Category[]>('move_category', { id, parentId, sortOrder });
}

/** 拖拽插入：放到目标卡左/右边缘时，插入后与目标同级且紧邻。 */
export function moveCategoryBeside(
  id: string,
  targetId: string,
  after: boolean,
): Promise<Category[]> {
  return call<Category[]>('move_category_beside', { id, targetId, after });
}

/** 同级排序：delta 为 -1 上移、1 下移；到头时后端什么也不做。 */
export function swapCategoryOrder(id: string, delta: number): Promise<Category[]> {
  return call<Category[]>('swap_category_order', { id, delta });
}

export function deleteCategory(id: string): Promise<Category[]> {
  return call<Category[]>('delete_category', { id });
}

export function assignItemsToCategory(categoryId: string, itemIds: string[]): Promise<Category[]> {
  return call<Category[]>('assign_items_to_category', { categoryId, itemIds });
}

export function unassignItemsFromCategory(
  categoryId: string,
  itemIds: string[],
): Promise<Category[]> {
  return call<Category[]>('unassign_items_from_category', { categoryId, itemIds });
}

/** 详情页用：整体替换某个条目的分类集合。 */
export function setItemCategories(itemId: string, categoryIds: string[]): Promise<Category[]> {
  return call<Category[]>('set_item_categories', { itemId, categoryIds });
}

/** 分类层里的条目：只查库、不探测目录，所以不带文件数与集数。 */
export function listCategoryItems(categoryId: string): Promise<ItemCandidate[]> {
  return call<ItemCandidate[]>('list_category_items', { categoryId });
}

/**
 * 待归类抽屉的候选条目：只查库、不探测目录，因此不带文件数与集数。
 * `categoryId` 为空表示根层（返回全部条目）。
 */
export interface ItemCandidate {
  id: string;
  kind: ItemKind;
  title: string;
  folderPath: string;
  nsfw: NsfwState;
}

export function listCategoryCandidates(categoryId: string | null): Promise<ItemCandidate[]> {
  return call<ItemCandidate[]>('list_category_candidates', { categoryId });
}

/** 没有归入任何分类的条目（分类页「未分类」节点）。 */
export function listUncategorizedItems(): Promise<ItemCandidate[]> {
  return call<ItemCandidate[]>('list_uncategorized_items');
}

/** 分类内条目排序：把某个条目插到目标条目的前面 / 后面。 */
export function moveCategoryItem(
  categoryId: string,
  itemId: string,
  targetId: string,
  after: boolean,
): Promise<ItemCandidate[]> {
  return call<ItemCandidate[]>('move_category_item', { categoryId, itemId, targetId, after });
}

export function itemCategories(itemId: string): Promise<Category[]> {
  return call<Category[]>('item_categories', { itemId });
}

/** 切换封面来源（title / carousel）。自定义图片走 setCategoryCoverImage。 */
export function setCategoryCover(
  id: string,
  kind: Exclude<Category['coverKind'], 'image'>,
): Promise<Category[]> {
  return call<Category[]>('set_category_cover', { id, kind });
}

/** 保存用户选的封面图：data 为 base64（不含 data URL 前缀）。 */
export function setCategoryCoverImage(
  id: string,
  fileName: string,
  data: string,
): Promise<Category[]> {
  return call<Category[]>('set_category_cover_image', { id, fileName, data });
}

/** 自定义封面的 data URL（键为分类 id）。 */
export function categoryCoverImages(): Promise<Record<string, string>> {
  return call<Record<string, string>>('category_cover_images');
}

/** 轮播用：每个分类子树里的条目 id（最多 limit 个，已按 NSFW 设置过滤）。 */
export function categoryCoverPreview(limit = 5): Promise<Record<string, string[]>> {
  return call<Record<string, string[]>>('category_cover_preview', { limit });
}
