//! libmpv 播放引擎：生命周期、控制代理线程、事件线程与状态快照。
//!
//! 线程模型：
//! - `mpv-control`：独占所有非渲染 libmpv 调用（初始化、命令、属性写、销毁）；
//! - `mpv-events`：唯一调用 `mpv_wait_event` 的线程，只读属性/事件，更新快照并向通知线程发消息；
//! - 原生渲染线程：由宿主 UI/合成线程承担（DirectComposition 有线程亲和性），
//!   仅通过 `MpvRenderer` 调用 `mpv_render_*`；
//! - `mpv-notify`：前端通知线程，节流/去重后通过 broadcast 广播 `MpvEvent`。
//!
//! 约束：`MpvRenderer` 必须先释放（`detach` / drop）再 `shutdown` 引擎，
//! 否则 `MpvRenderer` 持有的 `mpv_render_context` 会晚于 `mpv_terminate_destroy` 释放。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::broadcast;

use crate::error::{PlayerError, Result};

use super::events::{self, EngineNotice, MpvEvent, PlaybackEndReason};
use super::ffi::{
    MpvApi, RawMpvHandle, MPV_END_FILE_REASON_EOF, MPV_END_FILE_REASON_ERROR,
    MPV_END_FILE_REASON_QUIT, MPV_END_FILE_REASON_STOP, MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED,
    MPV_EVENT_LOG_MESSAGE, MPV_EVENT_NONE, MPV_EVENT_PLAYBACK_RESTART, MPV_EVENT_PROPERTY_CHANGE,
    MPV_EVENT_QUEUE_OVERFLOW, MPV_EVENT_SHUTDOWN, MPV_EVENT_START_FILE, MPV_FORMAT_DOUBLE,
    MPV_FORMAT_FLAG, MPV_FORMAT_NODE, MPV_FORMAT_STRING,
};
use super::properties;
use super::tracks::{self, TrackInfo, TrackKind};

/// 播放状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MpvStatus {
    Idle,
    Opening,
    Playing,
    Paused,
    Stopped,
    Ended,
    Error,
}

/// 引擎状态快照（`get_state` 返回；字段与前端 DTO 对齐使用 camelCase）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MpvState {
    pub status: MpvStatus,
    pub filename: Option<String>,
    pub media_title: Option<String>,
    pub position_seconds: Option<f64>,
    pub duration_seconds: Option<f64>,
    pub paused: bool,
    pub volume: f64,
    pub muted: bool,
    pub speed: f64,
    pub fullscreen: bool,
    pub audio_track_id: Option<i64>,
    pub subtitle_track_id: Option<i64>,
    pub video_track_id: Option<i64>,
    pub tracks: Vec<TrackInfo>,
    pub hwdec: Option<String>,
    pub error: Option<String>,
    /// 最近一次文件结束原因（EOF / 主动停止 / 错误等），新打开文件时清空。
    pub last_end_reason: Option<PlaybackEndReason>,
}

impl Default for MpvState {
    fn default() -> Self {
        Self {
            status: MpvStatus::Idle,
            filename: None,
            media_title: None,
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
            tracks: Vec::new(),
            hwdec: None,
            error: None,
            last_end_reason: None,
        }
    }
}

/// 引擎启动配置。
#[derive(Debug, Clone)]
pub struct MpvConfig {
    /// 显式指定 `libmpv-2.dll`；None 时按环境变量 `HASHITA_LIBMPV` / exe 目录搜索。
    pub dll_path: Option<PathBuf>,
    /// 音频输出驱动；None 使用 mpv 默认（真实扬声器），测试/无声场景可传 `"null"`。
    pub audio_output: Option<String>,
    /// 硬件解码模式，默认 `auto-safe`（不可用时自动回退软解）。
    pub hwdec: String,
    /// 每次打开新文件时恢复的默认倍速（0.25..=4.0）。
    pub default_speed: f64,
    /// 其余启动前选项（名称 / 值），由播放器设置中心映射而来；未知选项只告警不阻断启动。
    pub options: Vec<(String, String)>,
}

impl Default for MpvConfig {
    fn default() -> Self {
        Self {
            dll_path: None,
            audio_output: None,
            hwdec: "auto-safe".to_owned(),
            default_speed: 1.0,
            options: Vec::new(),
        }
    }
}

/// 播放性能监控快照（只读属性；无对应值时字段为 None）。
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MpvStats {
    /// 当前估算的视频帧率。
    pub fps: Option<f64>,
    /// 容器帧率。
    pub container_fps: Option<f64>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// 显示宽高比（`video-params/aspect`）；窗口比例锁定用。
    pub aspect: Option<f64>,
    pub pixel_format: Option<String>,
    pub hwdec: Option<String>,
    /// 缓存读取速度（字节/秒）。
    pub cache_speed_bytes: Option<f64>,
    /// 解复用缓存可播放时长（秒）。
    pub cache_duration_seconds: Option<f64>,
}

/// 媒体章节（mpv `chapter-list` 的只读投影）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MpvChapter {
    pub title: String,
    pub time_seconds: f64,
}

enum Command {
    Open { path: PathBuf, start_seconds: f64 },
    Play,
    Pause,
    Stop,
    Seek(f64),
    SetVolume(f64),
    SetMute(bool),
    SetSpeed(f64),
    SetFullscreen(bool),
    SelectAudio(Option<i64>),
    SelectSubtitle(Option<i64>),
    SelectVideo(Option<i64>),
    AddSubtitle(PathBuf),
    SetProperty { name: String, value: String },
    ValidateOptions(Vec<(String, String)>),
}

enum ControlMessage {
    Command {
        command: Command,
        reply: SyncSender<Result<()>>,
    },
    /// 事件线程触发的内部命令（续播 seek），不需要回执。
    Internal(Command),
    /// 读取性能监控快照（只在控制线程访问 libmpv 属性）。
    Stats {
        reply: SyncSender<Result<MpvStats>>,
    },
    /// 读取当前文件的章节列表（只在控制线程访问 libmpv 属性）。
    Chapters {
        reply: SyncSender<Result<Vec<MpvChapter>>>,
    },
    Shutdown {
        reply: SyncSender<()>,
    },
}

struct GateState {
    shutting_down: bool,
    render_attached: bool,
}

/// 引擎跨线程共享状态；`MpvRenderer` 也通过它持有 `Arc<MpvApi>` 与句柄。
pub(crate) struct EngineShared {
    pub(crate) api: Arc<MpvApi>,
    state: RwLock<MpvState>,
    gate: Mutex<GateState>,
    control_tx: Mutex<Option<Sender<ControlMessage>>>,
    handle: AtomicUsize,
    pending_seek: Mutex<Option<f64>>,
    current_path: Mutex<Option<String>>,
    switching: AtomicBool,
    active_entry_id: AtomicI64,
    default_speed: AtomicU64,
    event_stop: AtomicBool,
    notices: Sender<EngineNotice>,
    events: broadcast::Sender<MpvEvent>,
}

impl EngineShared {
    pub(crate) fn acquire_render(&self) -> Result<(Arc<MpvApi>, RawMpvHandle)> {
        let mut gate = self.gate.lock().map_err(|_| PlayerError::LockPoisoned)?;
        if gate.shutting_down {
            return Err(PlayerError::MpvShutdown);
        }
        if gate.render_attached {
            return Err(PlayerError::RenderAttached);
        }
        let raw = self.handle.load(Ordering::Acquire);
        if raw == 0 {
            return Err(PlayerError::MpvShutdown);
        }
        gate.render_attached = true;
        Ok((Arc::clone(&self.api), RawMpvHandle::from_usize(raw)))
    }

    pub(crate) fn release_render(&self) {
        if let Ok(mut gate) = self.gate.lock() {
            gate.render_attached = false;
        }
    }
}

/// libmpv 内嵌播放引擎（句柄 + 控制/事件/通知线程）。
pub struct MpvEngine {
    pub(crate) shared: Arc<EngineShared>,
    control_join: Mutex<Option<JoinHandle<()>>>,
    notifier_join: Mutex<Option<JoinHandle<()>>>,
    dll_path: PathBuf,
}

const OBSERVED_PROPERTIES: [(&str, i32, u64); 10] = [
    ("pause", MPV_FORMAT_FLAG, 1),
    ("time-pos", MPV_FORMAT_DOUBLE, 2),
    ("duration", MPV_FORMAT_DOUBLE, 3),
    ("volume", MPV_FORMAT_DOUBLE, 4),
    ("mute", MPV_FORMAT_FLAG, 5),
    ("speed", MPV_FORMAT_DOUBLE, 6),
    ("filename", MPV_FORMAT_STRING, 7),
    ("media-title", MPV_FORMAT_STRING, 8),
    ("track-list", MPV_FORMAT_NODE, 9),
    ("hwdec-current", MPV_FORMAT_STRING, 10),
];

/// libmpv 0.42 官方发布中 LGPL 构建的典型位置。
pub fn resolve_libmpv_path(config: &MpvConfig) -> Result<PathBuf> {
    if let Some(path) = &config.dll_path {
        if path.is_file() {
            return Ok(path.clone());
        }
        return Err(PlayerError::MpvUnavailable(format!(
            "指定的 libmpv 动态库不存在：{}",
            path.display()
        )));
    }

    if let Some(raw) = std::env::var_os("HASHITA_LIBMPV") {
        let path = PathBuf::from(raw);
        let candidate = if path.is_dir() {
            path.join("libmpv-2.dll")
        } else {
            path
        };
        if candidate.is_file() {
            return Ok(candidate);
        }
        return Err(PlayerError::MpvUnavailable(format!(
            "HASHITA_LIBMPV 指向的 libmpv 不存在：{}",
            candidate.display()
        )));
    }

    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("libmpv").join("libmpv-2.dll"));
            candidates.push(dir.join("libmpv-2.dll"));
            candidates.push(dir.join("resources").join("libmpv").join("libmpv-2.dll"));
        }
    }
    if let Some(found) = candidates.iter().find(|path| path.is_file()) {
        return Ok(found.clone());
    }
    let searched = candidates
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join("；");
    Err(PlayerError::MpvUnavailable(format!(
        "未找到 libmpv-2.dll（已搜索：{searched}；可用 HASHITA_LIBMPV 或配置显式指定）"
    )))
}

impl MpvEngine {
    /// 创建并初始化引擎（同步等待 libmpv 初始化完成）。失败时保证已清理已创建的资源。
    pub fn new(config: MpvConfig) -> Result<Self> {
        let dll_path = resolve_libmpv_path(&config)?;
        let api = MpvApi::load(&dll_path)?;
        tracing::debug!(path = %dll_path.display(), "加载 libmpv 动态库");

        let (events_tx, _) = broadcast::channel::<MpvEvent>(128);
        let (notices_tx, notices_rx) = events::notice_channel();
        let (cmd_tx, cmd_rx) = mpsc::channel::<ControlMessage>();
        let default_speed = if config.default_speed.is_finite() {
            config.default_speed.clamp(0.25, 4.0)
        } else {
            1.0
        };

        let shared = Arc::new(EngineShared {
            api: Arc::clone(&api),
            state: RwLock::new(MpvState::default()),
            gate: Mutex::new(GateState {
                shutting_down: false,
                render_attached: false,
            }),
            control_tx: Mutex::new(Some(cmd_tx)),
            handle: AtomicUsize::new(0),
            pending_seek: Mutex::new(None),
            current_path: Mutex::new(None),
            switching: AtomicBool::new(false),
            active_entry_id: AtomicI64::new(0),
            default_speed: AtomicU64::new(default_speed.to_bits()),
            event_stop: AtomicBool::new(false),
            notices: notices_tx,
            events: events_tx,
        });

        let (ready_tx, ready_rx) = mpsc::channel::<Result<()>>();
        let control_join = spawn_control_thread(
            Arc::clone(&api),
            Arc::clone(&shared),
            config,
            cmd_rx,
            ready_tx,
        )?;

        match ready_rx.recv() {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                let _ = control_join.join();
                return Err(err);
            }
            Err(_) => {
                let _ = control_join.join();
                return Err(PlayerError::MpvInit("libmpv 控制线程异常退出".to_owned()));
            }
        }

        let notifier_join = match events::spawn_notifier(notices_rx, shared.events.clone()) {
            Ok(join) => join,
            Err(err) => {
                stop_control(&shared);
                let _ = control_join.join();
                return Err(PlayerError::MpvInit(format!("创建事件通知线程失败：{err}")));
            }
        };

        Ok(Self {
            shared,
            control_join: Mutex::new(Some(control_join)),
            notifier_join: Mutex::new(Some(notifier_join)),
            dll_path,
        })
    }

    pub fn dll_path(&self) -> &Path {
        &self.dll_path
    }

    /// 订阅引擎事件。多个订阅者各自收到广播；没有订阅者时事件直接丢弃。
    pub fn subscribe(&self) -> broadcast::Receiver<MpvEvent> {
        self.shared.events.subscribe()
    }

    /// 读取当前状态快照（不阻塞、不调用 libmpv）。
    pub fn get_state(&self) -> Result<MpvState> {
        let state = self
            .shared
            .state
            .read()
            .map_err(|_| PlayerError::LockPoisoned)?;
        Ok(state.clone())
    }

    /// 列出当前媒体轨道（由事件线程在文件加载/轨道变化时刷新）。
    pub fn list_tracks(&self) -> Result<Vec<TrackInfo>> {
        let state = self
            .shared
            .state
            .read()
            .map_err(|_| PlayerError::LockPoisoned)?;
        Ok(state.tracks.clone())
    }

    /// 打开媒体并从 `start_seconds` 开始播放。
    ///
    /// 入口立即返回：实际加载结果通过 `FileLoaded` / `Error` 事件与 `get_state` 反映。
    /// 文件不存在在入口同步报错；损坏文件在加载阶段以 `Error` 事件与 `Error` 状态返回。
    pub fn open(&self, path: &Path, start_seconds: f64) -> Result<()> {
        self.send_command(Command::Open {
            path: path.to_path_buf(),
            start_seconds,
        })
    }

    /// 继续播放（取消暂停）。没有已加载媒体时返回 `MpvNotPlaying`。
    pub fn play(&self) -> Result<()> {
        self.send_command(Command::Play)
    }

    /// 暂停播放。
    pub fn pause(&self) -> Result<()> {
        self.send_command(Command::Pause)
    }

    /// 停止播放并卸载媒体（状态变为 `Stopped`）。
    pub fn stop(&self) -> Result<()> {
        self.send_command(Command::Stop)
    }

    /// 绝对跳转到 `seconds` 秒（须在 0..=duration 内，时长未知时仅校验非负）。
    pub fn seek(&self, seconds: f64) -> Result<()> {
        self.send_command(Command::Seek(seconds))
    }

    /// 设置音量（0..=100）。
    pub fn set_volume(&self, volume: f64) -> Result<()> {
        self.send_command(Command::SetVolume(volume))
    }

    /// 设置静音。
    pub fn set_mute(&self, muted: bool) -> Result<()> {
        self.send_command(Command::SetMute(muted))
    }

    /// 设置播放速度（0.25..=4.0）。
    pub fn set_speed(&self, speed: f64) -> Result<()> {
        self.send_command(Command::SetSpeed(speed))
    }

    /// 更新「打开新文件时恢复的默认倍速」（不改变当前会话正在使用的倍速）。
    pub fn set_default_speed(&self, speed: f64) -> Result<()> {
        if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
            return Err(PlayerError::MpvInvalidArgument(
                "默认倍速必须在 0.25 到 4.0 之间".to_owned(),
            ));
        }
        self.shared
            .default_speed
            .store(speed.to_bits(), Ordering::Release);
        Ok(())
    }

    /// 记录全屏标记（窗口全屏由宿主控制；引擎将其纳入状态快照）。
    pub fn set_fullscreen(&self, enabled: bool) -> Result<()> {
        self.send_command(Command::SetFullscreen(enabled))
    }

    /// 按「轨道类型 + 轨道 ID」选择轨道。
    ///
    /// libmpv 的 track id 只在同类型内唯一（音频/字幕/视频都可能出现 id=1），
    /// 因此不能只用数字 ID 定位，必须同时给类型。
    pub fn select_track(&self, kind: TrackKind, track_id: i64) -> Result<()> {
        match kind {
            TrackKind::Audio => self.select_audio_track(Some(track_id)),
            TrackKind::Subtitle => self.select_subtitle_track(Some(track_id)),
            TrackKind::Video => self.send_command(Command::SelectVideo(Some(track_id))),
            TrackKind::Unknown => Err(PlayerError::MpvInvalidArgument(format!(
                "未知轨道类型与 ID {track_id}"
            ))),
        }
    }

    /// 选择音频轨；`None` 恢复自动选择。
    pub fn select_audio_track(&self, track_id: Option<i64>) -> Result<()> {
        self.send_command(Command::SelectAudio(track_id))
    }

    /// 选择字幕轨；`None` 关闭字幕（`sid=no`）。
    pub fn select_subtitle_track(&self, track_id: Option<i64>) -> Result<()> {
        self.send_command(Command::SelectSubtitle(track_id))
    }

    /// 关闭字幕。
    pub fn disable_subtitles(&self) -> Result<()> {
        self.select_subtitle_track(None)
    }

    /// 加载外挂字幕并选中（`sub-add <path> select`）。
    pub fn add_subtitle(&self, path: &Path) -> Result<()> {
        self.send_command(Command::AddSubtitle(path.to_path_buf()))
    }

    /// 关闭引擎：停止播放、销毁 libmpv 句柄与全部线程（幂等）。
    ///
    /// 若仍有 `MpvRenderer` 挂载，返回 `PlayerError::RenderAttached` 且不破坏状态；
    /// 调用方需先在渲染线程 `detach` 渲染器。
    pub fn shutdown(&self) -> Result<()> {
        {
            let mut gate = self
                .shared
                .gate
                .lock()
                .map_err(|_| PlayerError::LockPoisoned)?;
            if gate.shutting_down {
                return Ok(());
            }
            if gate.render_attached {
                return Err(PlayerError::RenderAttached);
            }
            gate.shutting_down = true;
        }

        let sender = {
            let mut guard = self
                .shared
                .control_tx
                .lock()
                .map_err(|_| PlayerError::LockPoisoned)?;
            guard.take()
        };
        if let Some(tx) = sender {
            let (reply_tx, reply_rx) = mpsc::sync_channel::<()>(1);
            if tx
                .send(ControlMessage::Shutdown { reply: reply_tx })
                .is_ok()
            {
                let _ = reply_rx.recv_timeout(Duration::from_secs(10));
            }
        }
        if let Ok(mut guard) = self.control_join.lock() {
            if let Some(join) = guard.take() {
                let _ = join.join();
            }
        }

        // 控制线程已退出并销毁了 mpv；通知线程收到 Stop 后退出。
        let _ = self.shared.notices.send(EngineNotice::Stop);
        if let Ok(mut guard) = self.notifier_join.lock() {
            if let Some(join) = guard.take() {
                let _ = join.join();
            }
        }

        if let Ok(mut state) = self.shared.state.write() {
            if matches!(
                state.status,
                MpvStatus::Opening | MpvStatus::Playing | MpvStatus::Paused
            ) {
                state.status = MpvStatus::Stopped;
                state.paused = false;
            }
        }
        Ok(())
    }

    /// 运行时设置一个 mpv 属性（`mpv_set_property_string` 语义，只在控制线程执行）。
    pub fn set_property_string(&self, name: &str, value: &str) -> Result<()> {
        self.send_command(Command::SetProperty {
            name: name.to_owned(),
            value: value.to_owned(),
        })
    }

    /// 用一次性 mpv 句柄校验选项名与取值是否被当前 libmpv 构建接受（不触碰播放中的句柄）。
    pub fn validate_options(&self, options: &[(String, String)]) -> Result<()> {
        if options.is_empty() {
            return Ok(());
        }
        self.send_command(Command::ValidateOptions(options.to_vec()))
    }

    /// 读取当前播放性能监控快照（无媒体/属性不可用时对应字段为 None）。
    pub fn stats(&self) -> Result<MpvStats> {
        let tx = {
            let guard = self
                .shared
                .control_tx
                .lock()
                .map_err(|_| PlayerError::LockPoisoned)?;
            guard.clone().ok_or(PlayerError::MpvShutdown)?
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<MpvStats>>(1);
        tx.send(ControlMessage::Stats { reply: reply_tx })
            .map_err(|_| PlayerError::MpvShutdown)?;
        reply_rx.recv().map_err(|_| PlayerError::MpvShutdown)?
    }

    /// 读取当前文件的章节列表；无章节或没有文件时返回空列表。
    pub fn chapters(&self) -> Result<Vec<MpvChapter>> {
        let tx = {
            let guard = self
                .shared
                .control_tx
                .lock()
                .map_err(|_| PlayerError::LockPoisoned)?;
            guard.clone().ok_or(PlayerError::MpvShutdown)?
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<Vec<MpvChapter>>>(1);
        tx.send(ControlMessage::Chapters { reply: reply_tx })
            .map_err(|_| PlayerError::MpvShutdown)?;
        reply_rx.recv().map_err(|_| PlayerError::MpvShutdown)?
    }

    fn send_command(&self, command: Command) -> Result<()> {
        let tx = {
            let guard = self
                .shared
                .control_tx
                .lock()
                .map_err(|_| PlayerError::LockPoisoned)?;
            guard.clone().ok_or(PlayerError::MpvShutdown)?
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<()>>(1);
        tx.send(ControlMessage::Command {
            command,
            reply: reply_tx,
        })
        .map_err(|_| PlayerError::MpvShutdown)?;
        reply_rx.recv().map_err(|_| PlayerError::MpvShutdown)?
    }
}

impl Drop for MpvEngine {
    fn drop(&mut self) {
        if let Err(err) = self.shutdown() {
            tracing::warn!(error = %err, "MpvEngine 析构时关闭失败");
        }
    }
}

// ---------------------------------------------------------------------------
// 控制线程
// ---------------------------------------------------------------------------

fn spawn_control_thread(
    api: Arc<MpvApi>,
    shared: Arc<EngineShared>,
    config: MpvConfig,
    cmd_rx: Receiver<ControlMessage>,
    ready_tx: Sender<Result<()>>,
) -> Result<JoinHandle<()>> {
    thread::Builder::new()
        .name("mpv-control".to_owned())
        .spawn(move || control_main(api, shared, config, cmd_rx, ready_tx))
        .map_err(|err| PlayerError::MpvInit(format!("创建控制线程失败：{err}")))
}

fn control_main(
    api: Arc<MpvApi>,
    shared: Arc<EngineShared>,
    config: MpvConfig,
    cmd_rx: Receiver<ControlMessage>,
    ready_tx: Sender<Result<()>>,
) {
    let init = init_player(&api, &shared, &config);
    let (handle, event_join) = match init {
        Ok(pair) => pair,
        Err(err) => {
            let _ = ready_tx.send(Err(err));
            return;
        }
    };

    if ready_tx.send(Ok(())).is_err() {
        // 引擎在初始化期间已被丢弃，按关闭流程清理。
        shutdown_control(&api, &shared, handle, event_join);
        return;
    }

    loop {
        match cmd_rx.recv() {
            Ok(ControlMessage::Command { command, reply }) => {
                let result = execute_command(&api, &shared, handle, command);
                let _ = reply.send(result);
            }
            Ok(ControlMessage::Internal(command)) => {
                if let Err(err) = execute_command(&api, &shared, handle, command) {
                    tracing::debug!(error = %err, "内部播放命令失败");
                }
            }
            Ok(ControlMessage::Stats { reply }) => {
                let _ = reply.send(collect_stats(&api, handle));
            }
            Ok(ControlMessage::Chapters { reply }) => {
                let _ = reply.send(collect_chapters(&api, handle));
            }
            Ok(ControlMessage::Shutdown { reply }) => {
                shutdown_control(&api, &shared, handle, event_join);
                let _ = reply.send(());
                break;
            }
            Err(_) => {
                shutdown_control(&api, &shared, handle, event_join);
                break;
            }
        }
    }
}

fn stop_control(shared: &EngineShared) {
    let sender = shared
        .control_tx
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    if let Some(tx) = sender {
        let (reply_tx, reply_rx) = mpsc::sync_channel::<()>(1);
        if tx
            .send(ControlMessage::Shutdown { reply: reply_tx })
            .is_ok()
        {
            let _ = reply_rx.recv_timeout(Duration::from_secs(10));
        }
    }
}

fn init_player(
    api: &Arc<MpvApi>,
    shared: &Arc<EngineShared>,
    config: &MpvConfig,
) -> Result<(RawMpvHandle, JoinHandle<()>)> {
    let handle = api.create_handle()?;

    let mut options: Vec<(&str, String)> = vec![
        ("config", "no".to_owned()),
        ("terminal", "no".to_owned()),
        ("msg-level", "all=warn".to_owned()),
        ("vo", "libmpv".to_owned()),
        ("hwdec", config.hwdec.clone()),
        ("idle", "yes".to_owned()),
        ("keep-open", "no".to_owned()),
        ("pause", "no".to_owned()),
        ("osc", "no".to_owned()),
        ("input-default-bindings", "no".to_owned()),
        ("input-vo-keyboard", "no".to_owned()),
        ("input-cursor", "no".to_owned()),
        // 外挂字幕：同目录同名（含 .sc / .chs / .chs&jpn / .简体 等前后缀，fuzzy 前缀匹配）
        // 与常见字幕子目录（Windows 上路径列表分隔符为 `;`）；默认优先简体中文。
        ("sub-auto", "fuzzy".to_owned()),
        (
            "sub-file-paths",
            "sub;subs;subtitles;subtitle;caption;captions;chs;cht;sc;tc;中文字幕;字幕;字幕组;外挂字幕"
                .to_owned(),
        ),
        (
            "slang",
            "chs,sc,chi,zh,zh-cn,zh-hans,cht,tc,zh-hant,zh-tw,eng,en,jpn,ja".to_owned(),
        ),
    ];
    if let Some(ao) = &config.audio_output {
        options.push(("ao", ao.clone()));
    }
    for (name, value) in &options {
        if let Err(err) = api.set_option(handle, name, value) {
            tracing::warn!(option = name, value = %value, error = %err.message, "设置 libmpv 选项失败");
        }
    }
    for (name, value) in &config.options {
        if let Err(err) = api.set_option(handle, name, value) {
            tracing::warn!(option = name, value = %value, error = %err.message, "设置播放器设置选项失败");
        }
    }

    if let Err(err) = api.initialize_handle(handle) {
        api.terminate_destroy(handle);
        return Err(PlayerError::MpvInit(err.message));
    }

    if config.default_speed.is_finite() && (0.25..=4.0).contains(&config.default_speed) {
        if let Err(err) = properties::set_double(api, handle, "speed", config.default_speed) {
            tracing::warn!(error = %err.message, "设置默认倍速失败");
        }
    }

    for (name, format, id) in OBSERVED_PROPERTIES {
        if let Err(err) = api.observe_property(handle, id, name, format) {
            tracing::warn!(property = name, error = %err.message, "监听 libmpv 属性失败");
        }
    }
    if let Err(err) = api.request_log_messages(handle, "warn") {
        tracing::debug!(error = %err.message, "设置 libmpv 日志级别失败");
    }

    {
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        state.volume = properties::get_double(api, handle, "volume")
            .ok()
            .flatten()
            .unwrap_or(100.0);
        state.muted = properties::get_flag(api, handle, "mute")
            .ok()
            .flatten()
            .unwrap_or(false);
        state.speed = properties::get_double(api, handle, "speed")
            .ok()
            .flatten()
            .unwrap_or(1.0);
        state.paused = properties::get_flag(api, handle, "pause")
            .ok()
            .flatten()
            .unwrap_or(false);
        state.hwdec = properties::get_string(api, handle, "hwdec-current")
            .ok()
            .flatten();
    }

    shared.handle.store(handle.as_usize(), Ordering::Release);

    let event_api = Arc::clone(api);
    let event_shared = Arc::clone(shared);
    let event_join = match thread::Builder::new()
        .name("mpv-events".to_owned())
        .spawn(move || event_main(event_api, event_shared, handle))
    {
        Ok(join) => join,
        Err(err) => {
            shared.handle.store(0, Ordering::Release);
            api.terminate_destroy(handle);
            return Err(PlayerError::MpvInit(format!(
                "创建 libmpv 事件线程失败：{err}"
            )));
        }
    };
    Ok((handle, event_join))
}

fn shutdown_control(
    api: &Arc<MpvApi>,
    shared: &Arc<EngineShared>,
    handle: RawMpvHandle,
    event_join: JoinHandle<()>,
) {
    shared.event_stop.store(true, Ordering::Release);
    api.wakeup(handle);
    let _ = event_join.join();
    api.terminate_destroy(handle);
    shared.handle.store(0, Ordering::Release);
    tracing::debug!("libmpv 句柄已销毁");
}

// ---------------------------------------------------------------------------
// 控制命令执行（只在控制线程）
// ---------------------------------------------------------------------------

fn map_call(op: &str, err: super::ffi::MpvCallError) -> PlayerError {
    err.into_player_error(op.to_owned())
}

fn path_to_player_string(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn push_event(shared: &EngineShared, event: MpvEvent) {
    let _ = shared.notices.send(EngineNotice::Event(event));
}

fn send_internal(shared: &EngineShared, command: Command) {
    let tx = shared
        .control_tx
        .lock()
        .ok()
        .and_then(|guard| guard.clone());
    if let Some(tx) = tx {
        let _ = tx.send(ControlMessage::Internal(command));
    }
}

fn execute_command(
    api: &MpvApi,
    shared: &EngineShared,
    handle: RawMpvHandle,
    command: Command,
) -> Result<()> {
    match command {
        Command::Open {
            path,
            start_seconds,
        } => cmd_open(api, shared, handle, path, start_seconds),
        Command::Play => cmd_play(api, shared, handle),
        Command::Pause => cmd_pause(api, shared, handle),
        Command::Stop => cmd_stop(api, shared, handle),
        Command::Seek(seconds) => cmd_seek(api, shared, handle, seconds),
        Command::SetVolume(volume) => {
            if !volume.is_finite() || !(0.0..=100.0).contains(&volume) {
                return Err(PlayerError::MpvInvalidArgument(
                    "音量必须在 0 到 100 之间".to_owned(),
                ));
            }
            properties::set_double(api, handle, "volume", volume)
                .map_err(|err| map_call("设置音量", err))?;
            let mut state = shared
                .state
                .write()
                .map_err(|_| PlayerError::LockPoisoned)?;
            state.volume = volume;
            Ok(())
        }
        Command::SetMute(muted) => {
            properties::set_flag(api, handle, "mute", muted)
                .map_err(|err| map_call("设置静音", err))?;
            let mut state = shared
                .state
                .write()
                .map_err(|_| PlayerError::LockPoisoned)?;
            state.muted = muted;
            Ok(())
        }
        Command::SetSpeed(speed) => {
            if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
                return Err(PlayerError::MpvInvalidArgument(
                    "倍速必须在 0.25 到 4.0 之间".to_owned(),
                ));
            }
            properties::set_double(api, handle, "speed", speed)
                .map_err(|err| map_call("设置倍速", err))?;
            let mut state = shared
                .state
                .write()
                .map_err(|_| PlayerError::LockPoisoned)?;
            state.speed = speed;
            Ok(())
        }
        Command::SetFullscreen(enabled) => {
            let mut state = shared
                .state
                .write()
                .map_err(|_| PlayerError::LockPoisoned)?;
            state.fullscreen = enabled;
            Ok(())
        }
        Command::SelectAudio(id) => {
            select_track_property(api, shared, handle, "aid", TrackKind::Audio, id, "auto")
        }
        Command::SelectSubtitle(id) => {
            select_track_property(api, shared, handle, "sid", TrackKind::Subtitle, id, "no")
        }
        Command::SelectVideo(id) => {
            select_track_property(api, shared, handle, "vid", TrackKind::Video, id, "no")
        }
        Command::AddSubtitle(path) => cmd_add_subtitle(api, handle, path),
        Command::SetProperty { name, value } => properties::set_string(api, handle, &name, &value)
            .map_err(|err| map_call(&format!("设置属性 {name}"), err)),
        Command::ValidateOptions(entries) => cmd_validate_options(api, &entries),
    }
}

fn cmd_open(
    api: &MpvApi,
    shared: &EngineShared,
    handle: RawMpvHandle,
    path: PathBuf,
    start_seconds: f64,
) -> Result<()> {
    if !path.is_file() {
        return Err(PlayerError::MediaNotFound(path));
    }
    if !start_seconds.is_finite() || start_seconds < 0.0 {
        return Err(PlayerError::MpvInvalidArgument(
            "续播起点必须是非负有限秒数".to_owned(),
        ));
    }

    let mpv_path = path_to_player_string(&path);
    {
        let mut current = shared
            .current_path
            .lock()
            .map_err(|_| PlayerError::LockPoisoned)?;
        *current = Some(mpv_path.clone());
    }
    {
        let mut pending = shared
            .pending_seek
            .lock()
            .map_err(|_| PlayerError::LockPoisoned)?;
        *pending = if start_seconds > 0.0 {
            Some(start_seconds)
        } else {
            None
        };
    }
    shared.switching.store(true, Ordering::Release);
    shared.active_entry_id.store(0, Ordering::Release);
    let default_speed = f64::from_bits(shared.default_speed.load(Ordering::Acquire));
    if let Err(err) = properties::set_double(api, handle, "speed", default_speed) {
        tracing::debug!(error = %err.message, "loadfile 前重置默认倍速失败");
    }

    let was_paused = {
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        let was_paused = state.paused;
        state.status = MpvStatus::Opening;
        state.speed = default_speed;
        state.error = None;
        state.last_end_reason = None;
        state.position_seconds = Some(0.0);
        state.duration_seconds = None;
        state.tracks.clear();
        state.audio_track_id = None;
        state.subtitle_track_id = None;
        state.video_track_id = None;
        state.paused = false;
        state.filename = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned());
        state.media_title = None;
        was_paused
    };

    // 确保新文件不会被上一次的暂停状态卡住。
    if let Err(err) = properties::set_flag(api, handle, "pause", false) {
        tracing::debug!(error = %err.message, "loadfile 前取消暂停失败");
    }
    if let Err(err) = api.command(handle, &["loadfile", &mpv_path, "replace"]) {
        let err = map_call("loadfile", err);
        if let Ok(mut state) = shared.state.write() {
            state.status = MpvStatus::Error;
            state.error = Some(err.to_string());
        }
        shared.switching.store(false, Ordering::Release);
        return Err(err);
    }
    if was_paused {
        push_event(shared, MpvEvent::PausedChanged { paused: false });
    }
    Ok(())
}

fn cmd_play(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle) -> Result<()> {
    let (status, paused) = {
        let state = shared.state.read().map_err(|_| PlayerError::LockPoisoned)?;
        (state.status, state.paused)
    };
    match status {
        MpvStatus::Playing | MpvStatus::Paused | MpvStatus::Opening => {
            if !paused {
                return Ok(());
            }
            properties::set_flag(api, handle, "pause", false)
                .map_err(|err| map_call("继续播放", err))?;
            let mut state = shared
                .state
                .write()
                .map_err(|_| PlayerError::LockPoisoned)?;
            state.paused = false;
            if state.status == MpvStatus::Paused {
                state.status = MpvStatus::Playing;
            }
            drop(state);
            push_event(shared, MpvEvent::PausedChanged { paused: false });
            Ok(())
        }
        MpvStatus::Idle | MpvStatus::Stopped | MpvStatus::Ended | MpvStatus::Error => {
            Err(PlayerError::MpvNotPlaying)
        }
    }
}

fn cmd_pause(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle) -> Result<()> {
    let (status, paused) = {
        let state = shared.state.read().map_err(|_| PlayerError::LockPoisoned)?;
        (state.status, state.paused)
    };
    if matches!(
        status,
        MpvStatus::Idle | MpvStatus::Stopped | MpvStatus::Ended | MpvStatus::Error
    ) {
        return Err(PlayerError::MpvNotPlaying);
    }
    if paused {
        return Ok(());
    }
    properties::set_flag(api, handle, "pause", true).map_err(|err| map_call("暂停", err))?;
    {
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        state.paused = true;
        if state.status == MpvStatus::Playing {
            state.status = MpvStatus::Paused;
        }
    }
    push_event(shared, MpvEvent::PausedChanged { paused: true });
    Ok(())
}

fn cmd_stop(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle) -> Result<()> {
    shared.switching.store(false, Ordering::Release);
    {
        let mut pending = shared
            .pending_seek
            .lock()
            .map_err(|_| PlayerError::LockPoisoned)?;
        *pending = None;
    }
    let (status, paused) = {
        let state = shared.state.read().map_err(|_| PlayerError::LockPoisoned)?;
        (state.status, state.paused)
    };
    if matches!(
        status,
        MpvStatus::Idle | MpvStatus::Stopped | MpvStatus::Ended | MpvStatus::Error
    ) {
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        state.status = MpvStatus::Stopped;
        state.paused = false;
        if status != MpvStatus::Idle && state.last_end_reason.is_none() {
            state.last_end_reason = Some(PlaybackEndReason::Stop);
        }
        return Ok(());
    }

    api.command(handle, &["stop"])
        .map_err(|err| map_call("stop", err))?;
    {
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        state.status = MpvStatus::Stopped;
        state.paused = false;
        state.last_end_reason = Some(PlaybackEndReason::Stop);
    }
    if paused {
        push_event(shared, MpvEvent::PausedChanged { paused: false });
    }
    Ok(())
}

fn cmd_seek(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle, seconds: f64) -> Result<()> {
    if !seconds.is_finite() || seconds < 0.0 {
        return Err(PlayerError::MpvInvalidArgument(
            "跳转位置必须是非负有限秒数".to_owned(),
        ));
    }
    let (status, duration) = {
        let state = shared.state.read().map_err(|_| PlayerError::LockPoisoned)?;
        (state.status, state.duration_seconds)
    };
    if matches!(
        status,
        MpvStatus::Idle | MpvStatus::Stopped | MpvStatus::Ended | MpvStatus::Error
    ) {
        return Err(PlayerError::MpvNotPlaying);
    }
    if let Some(duration) = duration {
        if duration > 0.0 && seconds > duration + 0.001 {
            return Err(PlayerError::MpvInvalidArgument(format!(
                "跳转位置 {seconds:.1}s 超过媒体时长 {duration:.1}s"
            )));
        }
    }

    if status == MpvStatus::Opening {
        let mut pending = shared
            .pending_seek
            .lock()
            .map_err(|_| PlayerError::LockPoisoned)?;
        *pending = Some(seconds);
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        state.position_seconds = Some(seconds);
        return Ok(());
    }

    let seconds_text = format!("{seconds:.3}");
    api.command(handle, &["seek", &seconds_text, "absolute"])
        .map_err(|err| map_call("seek", err))?;
    let duration = {
        let mut state = shared
            .state
            .write()
            .map_err(|_| PlayerError::LockPoisoned)?;
        state.position_seconds = Some(seconds);
        state.duration_seconds
    };
    push_event(
        shared,
        MpvEvent::TimeChanged {
            position_seconds: seconds,
            duration_seconds: duration,
        },
    );
    Ok(())
}

fn select_track_property(
    api: &MpvApi,
    shared: &EngineShared,
    handle: RawMpvHandle,
    property: &str,
    kind: TrackKind,
    track_id: Option<i64>,
    none_value: &str,
) -> Result<()> {
    if let Some(id) = track_id {
        let tracks = {
            let state = shared.state.read().map_err(|_| PlayerError::LockPoisoned)?;
            state.tracks.clone()
        };
        if !tracks
            .iter()
            .any(|track| track.id == id && track.kind == kind)
        {
            return Err(PlayerError::MpvInvalidArgument(format!(
                "未知轨道（类型 {:?}，ID {id}）",
                kind
            )));
        }
    }
    let value = match track_id {
        Some(id) => id.to_string(),
        None => none_value.to_owned(),
    };
    properties::set_string(api, handle, property, &value)
        .map_err(|err| map_call(&format!("选择轨道 {property}={value}"), err))
}

fn cmd_add_subtitle(api: &MpvApi, handle: RawMpvHandle, path: PathBuf) -> Result<()> {
    if !path.is_file() {
        return Err(PlayerError::SubtitleNotFound(path));
    }
    let mpv_path = path_to_player_string(&path);
    api.command(handle, &["sub-add", &mpv_path, "select"])
        .map_err(|err| map_call("加载外挂字幕", err))
}

fn cmd_validate_options(api: &MpvApi, entries: &[(String, String)]) -> Result<()> {
    if entries.is_empty() {
        return Ok(());
    }
    let temp = api.create_handle()?;
    let mut failure: Option<(String, String, i32)> = None;
    for (name, value) in entries {
        if let Err(err) = api.set_option(temp, name, value) {
            failure = Some((name.clone(), err.message, err.code));
            break;
        }
    }
    api.terminate_destroy(temp);
    match failure {
        Some((name, message, code)) => Err(PlayerError::MpvInvalidArgument(format!(
            "当前 libmpv 不接受参数「{name}」：{message}（错误码 {code}）"
        ))),
        None => Ok(()),
    }
}

fn collect_stats(api: &MpvApi, handle: RawMpvHandle) -> Result<MpvStats> {
    let fps = properties::get_double(api, handle, "estimated-vf-fps")
        .ok()
        .flatten();
    let container_fps = properties::get_double(api, handle, "container-fps")
        .ok()
        .flatten();
    let video_codec = properties::get_string(api, handle, "video-codec")
        .ok()
        .flatten();
    let audio_codec = properties::get_string(api, handle, "audio-codec")
        .ok()
        .flatten();
    let mut aspect = properties::get_double(api, handle, "video-params/aspect")
        .ok()
        .flatten()
        .filter(|value| value.is_finite() && *value > 0.01);
    let (mut width, mut height, mut pixel_format) = (None, None, None);
    if let Ok(node) = properties::get_node(api, handle, "video-params") {
        width = node
            .get("w")
            .and_then(|value| value.as_i64())
            .map(|value| value.max(0) as u32);
        height = node
            .get("h")
            .and_then(|value| value.as_i64())
            .map(|value| value.max(0) as u32);
        pixel_format = node
            .get("pixelformat")
            .and_then(|value| value.as_str())
            .map(str::to_owned);
    }
    if aspect.is_none() {
        if let (Some(w), Some(h)) = (width, height) {
            if w > 0 && h > 0 {
                aspect = Some(f64::from(w) / f64::from(h));
            }
        }
    }
    let hwdec = properties::get_string(api, handle, "hwdec-current")
        .ok()
        .flatten();
    let cache_speed_bytes = properties::get_double(api, handle, "cache-speed")
        .ok()
        .flatten();
    let cache_duration_seconds = properties::get_double(api, handle, "demuxer-cache-duration")
        .ok()
        .flatten();
    Ok(MpvStats {
        fps,
        container_fps,
        video_codec,
        audio_codec,
        width,
        height,
        aspect,
        pixel_format,
        hwdec,
        cache_speed_bytes,
        cache_duration_seconds,
    })
}

fn collect_chapters(api: &MpvApi, handle: RawMpvHandle) -> Result<Vec<MpvChapter>> {
    let node = match properties::get_node(api, handle, "chapter-list") {
        Ok(node) => node,
        Err(err) => {
            tracing::debug!(error = %err.message, "读取 chapter-list 失败");
            return Ok(Vec::new());
        }
    };
    let properties::NodeValue::Array(entries) = node else {
        return Ok(Vec::new());
    };
    let mut chapters: Vec<MpvChapter> = entries
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            let time = entry.get("time").and_then(properties::NodeValue::as_f64)?;
            let title = entry
                .get("title")
                .and_then(properties::NodeValue::as_str)
                .map(str::trim)
                .filter(|title| !title.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("章节 {}", index + 1));
            Some(MpvChapter {
                title,
                time_seconds: time.max(0.0),
            })
        })
        .collect();
    chapters.sort_by(|left, right| left.time_seconds.total_cmp(&right.time_seconds));
    Ok(chapters)
}

// ---------------------------------------------------------------------------
// 事件线程
// ---------------------------------------------------------------------------

fn event_main(api: Arc<MpvApi>, shared: Arc<EngineShared>, handle: RawMpvHandle) {
    let mut last_sample = Instant::now();
    loop {
        if shared.event_stop.load(Ordering::Acquire) {
            break;
        }
        let event = api.wait_event(handle, 0.05);
        if event.event_id != MPV_EVENT_NONE {
            handle_event(&api, &shared, handle, &event);
        }
        if last_sample.elapsed() >= Duration::from_millis(200) {
            last_sample = Instant::now();
            sample_position(&api, &shared, handle);
        }
    }
    tracing::debug!("libmpv 事件线程退出");
}

fn handle_event(
    api: &MpvApi,
    shared: &EngineShared,
    handle: RawMpvHandle,
    event: &super::ffi::RawEvent,
) {
    match event.event_id {
        MPV_EVENT_PROPERTY_CHANGE => {
            if let Some(prop) = event.property() {
                handle_property(shared, &prop);
            }
        }
        MPV_EVENT_START_FILE => {
            if let Some(start) = event.start_file() {
                shared
                    .active_entry_id
                    .store(start.playlist_entry_id, Ordering::Release);
            }
            shared.switching.store(false, Ordering::Release);
            if let Ok(mut state) = shared.state.write() {
                state.status = MpvStatus::Opening;
                state.error = None;
            }
            let path = shared
                .current_path
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .unwrap_or_default();
            push_event(shared, MpvEvent::FileLoading { path });
        }
        MPV_EVENT_FILE_LOADED => handle_file_loaded(api, shared, handle),
        MPV_EVENT_END_FILE => handle_end_file(api, shared, event),
        MPV_EVENT_PLAYBACK_RESTART => sample_position(api, shared, handle),
        MPV_EVENT_LOG_MESSAGE => {
            if let Some(log) = event.log_message() {
                let text = log.text.trim_end();
                match log.level.as_str() {
                    "fatal" | "error" => {
                        tracing::error!(target: "mpv", prefix = %log.prefix, "{text}")
                    }
                    "warn" => tracing::warn!(target: "mpv", prefix = %log.prefix, "{text}"),
                    _ => tracing::debug!(target: "mpv", prefix = %log.prefix, "{text}"),
                }
            }
        }
        MPV_EVENT_QUEUE_OVERFLOW => {
            tracing::warn!("libmpv 事件队列溢出，部分事件被丢弃");
        }
        MPV_EVENT_SHUTDOWN => {
            tracing::warn!("收到 libmpv shutdown 事件");
        }
        _ => {}
    }
}

fn handle_property(shared: &EngineShared, prop: &super::ffi::RawProperty) {
    match prop.name.as_str() {
        "pause" => {
            let Some(paused) = properties::property_flag(prop) else {
                return;
            };
            let changed = {
                let Ok(mut state) = shared.state.write() else {
                    return;
                };
                let previous = state.paused;
                state.paused = paused;
                if matches!(state.status, MpvStatus::Playing | MpvStatus::Paused) {
                    state.status = if paused {
                        MpvStatus::Paused
                    } else {
                        MpvStatus::Playing
                    };
                }
                previous != paused
            };
            if changed {
                push_event(shared, MpvEvent::PausedChanged { paused });
            }
        }
        "time-pos" => {
            let Some(position) = properties::property_double(prop) else {
                return;
            };
            let position = position.max(0.0);
            let duration = {
                let Ok(mut state) = shared.state.write() else {
                    return;
                };
                state.position_seconds = Some(position);
                state.duration_seconds
            };
            push_event(
                shared,
                MpvEvent::TimeChanged {
                    position_seconds: position,
                    duration_seconds: duration,
                },
            );
        }
        "duration" => {
            let Some(duration) = properties::property_double(prop) else {
                return;
            };
            let duration = duration.max(0.0);
            let position = {
                let Ok(mut state) = shared.state.write() else {
                    return;
                };
                state.duration_seconds = Some(duration);
                state.position_seconds
            };
            if let Some(position) = position {
                push_event(
                    shared,
                    MpvEvent::TimeChanged {
                        position_seconds: position,
                        duration_seconds: Some(duration),
                    },
                );
            }
        }
        "volume" => {
            if let Some(volume) = properties::property_double(prop) {
                if let Ok(mut state) = shared.state.write() {
                    state.volume = volume;
                }
            }
        }
        "mute" => {
            if let Some(muted) = properties::property_flag(prop) {
                if let Ok(mut state) = shared.state.write() {
                    state.muted = muted;
                }
            }
        }
        "speed" => {
            if let Some(speed) = properties::property_double(prop) {
                if let Ok(mut state) = shared.state.write() {
                    state.speed = speed;
                }
            }
        }
        "filename" => {
            if let Some(filename) = properties::property_string(prop) {
                if !filename.is_empty() {
                    if let Ok(mut state) = shared.state.write() {
                        state.filename = Some(filename);
                    }
                }
            }
        }
        "media-title" => {
            if let Some(title) = properties::property_string(prop) {
                if let Ok(mut state) = shared.state.write() {
                    state.media_title = Some(title);
                }
            }
        }
        "hwdec-current" => {
            let value = properties::property_string(prop);
            if let Ok(mut state) = shared.state.write() {
                state.hwdec = value;
            }
        }
        "track-list" => {
            let node = properties::property_node(prop);
            let tracks = tracks::parse_track_list(&node);
            apply_tracks(shared, tracks);
        }
        _ => {}
    }
}

fn apply_tracks(shared: &EngineShared, tracks: Vec<TrackInfo>) {
    let audio_track_id = TrackInfo::selected_id(&tracks, TrackKind::Audio);
    let subtitle_track_id = TrackInfo::selected_id(&tracks, TrackKind::Subtitle);
    let video_track_id = TrackInfo::selected_id(&tracks, TrackKind::Video);
    let (changed, status) = {
        let Ok(mut state) = shared.state.write() else {
            return;
        };
        let changed = state.tracks != tracks
            || state.audio_track_id != audio_track_id
            || state.subtitle_track_id != subtitle_track_id
            || state.video_track_id != video_track_id;
        state.tracks = tracks.clone();
        state.audio_track_id = audio_track_id;
        state.subtitle_track_id = subtitle_track_id;
        state.video_track_id = video_track_id;
        (changed, state.status)
    };
    if changed && (status != MpvStatus::Idle || !tracks.is_empty()) {
        push_event(
            shared,
            MpvEvent::TracksChanged {
                tracks,
                audio_track_id,
                subtitle_track_id,
                video_track_id,
            },
        );
    }
}

fn refresh_tracks(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle) {
    match properties::get_node(api, handle, "track-list") {
        Ok(node) => apply_tracks(shared, tracks::parse_track_list(&node)),
        Err(err) => {
            tracing::debug!(error = %err.message, "读取 track-list 失败");
        }
    }
}

fn handle_file_loaded(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle) {
    refresh_tracks(api, shared, handle);
    let duration = properties::get_double(api, handle, "duration")
        .ok()
        .flatten()
        .map(|value| value.max(0.0));
    let pending_seek = shared
        .pending_seek
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    let (paused, path) = {
        let Ok(mut state) = shared.state.write() else {
            return;
        };
        state.status = if state.paused {
            MpvStatus::Paused
        } else {
            MpvStatus::Playing
        };
        state.error = None;
        if let Some(duration) = duration {
            state.duration_seconds = Some(duration);
        }
        if let Some(seconds) = pending_seek {
            state.position_seconds = Some(seconds);
        }
        (state.paused, state.filename.clone())
    };
    let path = shared
        .current_path
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .or(path)
        .unwrap_or_default();
    if let Some(seconds) = pending_seek {
        if seconds > 0.0 {
            send_internal(shared, Command::Seek(seconds));
        }
    }
    let duration = match shared.state.read() {
        Ok(state) => state.duration_seconds,
        Err(_) => duration,
    };
    tracing::info!(path = %path, duration_seconds = ?duration, paused, "媒体文件加载完成");
    push_event(
        shared,
        MpvEvent::FileLoaded {
            path,
            duration_seconds: duration,
        },
    );
}

fn set_terminal_state(
    shared: &EngineShared,
    status: MpvStatus,
    error: Option<String>,
    reason: PlaybackEndReason,
) {
    if let Ok(mut state) = shared.state.write() {
        state.status = status;
        state.paused = false;
        state.error = error;
        state.last_end_reason = Some(reason);
    }
}

fn handle_end_file(api: &MpvApi, shared: &EngineShared, event: &super::ffi::RawEvent) {
    let Some(end) = event.end_file() else {
        return;
    };
    if end.reason == MPV_END_FILE_REASON_EOF && event.error != 0 {
        // 某些 EOF 路径也会带错误码；保留错误信息便于诊断。
        tracing::debug!(code = event.error, "EOF 事件带错误码");
    }
    let reason = end.reason;
    if reason == super::ffi::MPV_END_FILE_REASON_REDIRECT {
        return;
    }

    let switching = shared.switching.load(Ordering::Acquire);
    if switching
        && matches!(
            reason,
            MPV_END_FILE_REASON_STOP | MPV_END_FILE_REASON_QUIT | MPV_END_FILE_REASON_EOF
        )
    {
        // 旧文件被新的 loadfile replace 取代时产生的结束事件，不属于当前会话。
        return;
    }
    let active_entry = shared.active_entry_id.load(Ordering::Acquire);
    if active_entry != 0 && end.playlist_entry_id != 0 && end.playlist_entry_id != active_entry {
        return;
    }
    shared.switching.store(false, Ordering::Release);
    if let Ok(mut pending) = shared.pending_seek.lock() {
        *pending = None;
    }
    let path = shared
        .current_path
        .lock()
        .ok()
        .and_then(|guard| guard.clone());

    match reason {
        MPV_END_FILE_REASON_EOF => {
            set_terminal_state(shared, MpvStatus::Ended, None, PlaybackEndReason::Eof);
            push_event(
                shared,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Eof,
                },
            );
        }
        MPV_END_FILE_REASON_STOP => {
            set_terminal_state(shared, MpvStatus::Stopped, None, PlaybackEndReason::Stop);
            push_event(
                shared,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Stop,
                },
            );
        }
        MPV_END_FILE_REASON_QUIT => {
            set_terminal_state(shared, MpvStatus::Stopped, None, PlaybackEndReason::Quit);
            push_event(
                shared,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Quit,
                },
            );
        }
        MPV_END_FILE_REASON_ERROR => {
            let message = if end.error != 0 {
                format!("{}（错误码 {}）", api.error_text(end.error), end.error)
            } else {
                "播放失败".to_owned()
            };
            tracing::warn!(path = ?path, error = %message, "媒体播放失败");
            set_terminal_state(
                shared,
                MpvStatus::Error,
                Some(message.clone()),
                PlaybackEndReason::Error,
            );
            push_event(shared, MpvEvent::Error { message, path });
            push_event(
                shared,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Error,
                },
            );
        }
        other => {
            tracing::debug!(reason = other, "未识别的播放结束原因");
            set_terminal_state(shared, MpvStatus::Stopped, None, PlaybackEndReason::Unknown);
            push_event(
                shared,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Unknown,
                },
            );
        }
    }
}

fn sample_position(api: &MpvApi, shared: &EngineShared, handle: RawMpvHandle) {
    let position = properties::get_double(api, handle, "time-pos")
        .ok()
        .flatten()
        .map(|value| value.max(0.0));
    let duration = properties::get_double(api, handle, "duration")
        .ok()
        .flatten()
        .map(|value| value.max(0.0));
    let (emit, position_seconds, duration_seconds) = {
        let Ok(mut state) = shared.state.write() else {
            return;
        };
        let mut changed = false;
        if let Some(position) = position {
            if state
                .position_seconds
                .map(|old| (old - position).abs() > 0.005)
                .unwrap_or(true)
            {
                state.position_seconds = Some(position);
                changed = true;
            }
        }
        if let Some(duration) = duration {
            if state.duration_seconds != Some(duration) {
                state.duration_seconds = Some(duration);
                changed = true;
            }
        }
        (changed, state.position_seconds, state.duration_seconds)
    };
    if emit {
        if let Some(position_seconds) = position_seconds {
            push_event(
                shared,
                MpvEvent::TimeChanged {
                    position_seconds,
                    duration_seconds,
                },
            );
        }
    }
}
