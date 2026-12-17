//! 无窗口媒体探测与封面缩略图生成：独立 libmpv 句柄（`vo=null, ao=null`）。
//!
//! 用于条目文件清单的后台元数据探测（时长/分辨率/编码/帧率/声道）以及封面模式缩略图缓存。
//! 与进度条预览的 `MpvThumbnailer` 分开实例，避免后台批量探测抢占实时拖动预览。
//! 只在独立工作线程访问句柄（libmpv 单线程 `wait_event` 约束）。

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::error::{PlayerError, Result};

use super::ffi::{
    MpvApi, RawMpvHandle, MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED, MPV_EVENT_NONE,
    MPV_EVENT_PLAYBACK_RESTART,
};
use super::properties::{self, NodeValue};

const EVENT_TIMEOUT: Duration = Duration::from_secs(8);
const COVER_SCALE: &str = "480:-2";

/// 单个媒体文件的探测结果（全部字段允许缺失，探测失败的文件也会缓存空结果避免反复重试）。
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub duration_ms: Option<i64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// 容器格式（mpv `file-format`，如 `mkv` / `mp4`）。
    pub container: Option<String>,
    /// 视频编码短名（mpv `video-format`，如 `hevc` / `h264`）。
    pub video_codec: Option<String>,
    /// 音频编码短名（mpv `audio-codec-name`，如 `flac` / `aac`）。
    pub audio_codec: Option<String>,
    pub audio_channels: Option<u32>,
    pub fps: Option<f64>,
}

enum Message {
    Inspect {
        media: PathBuf,
        reply: mpsc::SyncSender<Result<MediaInfo>>,
    },
    Snapshot {
        media: PathBuf,
        time_seconds: f64,
        output: PathBuf,
        reply: mpsc::SyncSender<Result<()>>,
    },
    Shutdown {
        reply: mpsc::SyncSender<()>,
    },
}

/// 线程安全的后台探测/缩略图生成器（请求经通道串行交给单个工作线程）。
pub struct FileInspector {
    tx: Mutex<Option<Sender<Message>>>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl FileInspector {
    pub fn new(dll_path: &Path) -> Result<Self> {
        let api = MpvApi::load(dll_path)?;
        let (tx, rx) = mpsc::channel::<Message>();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<()>>(1);
        let join = thread::Builder::new()
            .name("mpv-file-inspector".to_owned())
            .spawn(move || match InspectWorker::new(api) {
                Ok(mut worker) => {
                    let _ = ready_tx.send(Ok(()));
                    worker.run(rx);
                    worker.shutdown();
                }
                Err(err) => {
                    let message = err.to_string();
                    let _ = ready_tx.send(Err(err));
                    for request in rx {
                        match request {
                            Message::Inspect { reply, .. } => {
                                let _ = reply.send(Err(PlayerError::MpvInit(message.clone())));
                            }
                            Message::Snapshot { reply, .. } => {
                                let _ = reply.send(Err(PlayerError::MpvInit(message.clone())));
                            }
                            Message::Shutdown { reply } => {
                                let _ = reply.send(());
                            }
                        }
                    }
                }
            })
            .map_err(|err| PlayerError::MpvInit(format!("创建媒体探测线程失败：{err}")))?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                tx: Mutex::new(Some(tx)),
                join: Mutex::new(Some(join)),
            }),
            Ok(Err(err)) => {
                let _ = join.join();
                Err(err)
            }
            Err(_) => {
                let _ = join.join();
                Err(PlayerError::MpvInit("媒体探测线程启动失败".to_owned()))
            }
        }
    }

    /// 读取媒体文件元数据。
    pub fn inspect(&self, media: &Path) -> Result<MediaInfo> {
        if !media.is_file() {
            return Err(PlayerError::MediaNotFound(media.to_path_buf()));
        }
        let sender = self.sender()?;
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<MediaInfo>>(1);
        sender
            .send(Message::Inspect {
                media: media.to_path_buf(),
                reply: reply_tx,
            })
            .map_err(|_| PlayerError::MpvShutdown)?;
        reply_rx
            .recv_timeout(Duration::from_secs(15))
            .map_err(|_| PlayerError::MpvInit("媒体探测请求超时".to_owned()))?
    }

    /// 截取指定时间点画面并保存到 `output`（JPEG）。
    pub fn snapshot_to(&self, media: &Path, time_seconds: f64, output: &Path) -> Result<()> {
        if !media.is_file() {
            return Err(PlayerError::MediaNotFound(media.to_path_buf()));
        }
        if !time_seconds.is_finite() || time_seconds < 0.0 {
            return Err(PlayerError::MpvInvalidArgument(
                "截图时间必须是非负有限秒数".to_owned(),
            ));
        }
        if let Some(parent) = output.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|err| PlayerError::MpvInit(format!("创建缩略图目录失败：{err}")))?;
        }
        let sender = self.sender()?;
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<()>>(1);
        sender
            .send(Message::Snapshot {
                media: media.to_path_buf(),
                time_seconds,
                output: output.to_path_buf(),
                reply: reply_tx,
            })
            .map_err(|_| PlayerError::MpvShutdown)?;
        reply_rx
            .recv_timeout(Duration::from_secs(15))
            .map_err(|_| PlayerError::MpvInit("缩略图请求超时".to_owned()))?
    }

    fn sender(&self) -> Result<Sender<Message>> {
        self.tx
            .lock()
            .map_err(|_| PlayerError::LockPoisoned)?
            .clone()
            .ok_or(PlayerError::MpvShutdown)
    }
}

impl Drop for FileInspector {
    fn drop(&mut self) {
        let sender = self.tx.lock().ok().and_then(|mut guard| guard.take());
        if let Some(sender) = sender {
            let (reply_tx, reply_rx) = mpsc::sync_channel::<()>(1);
            if sender.send(Message::Shutdown { reply: reply_tx }).is_ok() {
                let _ = reply_rx.recv_timeout(Duration::from_secs(2));
            }
        }
        if let Some(join) = self.join.lock().ok().and_then(|mut guard| guard.take()) {
            let _ = join.join();
        }
    }
}

struct InspectWorker {
    api: Arc<MpvApi>,
    handle: RawMpvHandle,
    loaded: Option<PathBuf>,
}

impl InspectWorker {
    fn new(api: Arc<MpvApi>) -> Result<Self> {
        let handle = api.create_handle()?;
        let options: [(&str, &str); 16] = [
            ("config", "no"),
            ("terminal", "no"),
            ("msg-level", "all=error"),
            ("vo", "null"),
            ("ao", "null"),
            ("idle", "yes"),
            ("pause", "yes"),
            ("keep-open", "no"),
            ("hwdec", "no"),
            ("osc", "no"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("input-cursor", "no"),
            ("sub-auto", "no"),
            ("vf", COVER_SCALE),
            ("screenshot-format", "jpg"),
        ];
        for (name, value) in options {
            if let Err(err) = api.set_option(handle, name, value) {
                tracing::debug!(option = name, error = %err.message, "设置媒体探测选项失败");
            }
        }
        if let Err(err) = api.set_option(handle, "screenshot-jpeg-quality", "82") {
            tracing::debug!(error = %err.message, "设置缩略图质量失败");
        }
        if let Err(err) = api.initialize_handle(handle) {
            api.terminate_destroy(handle);
            return Err(PlayerError::MpvInit(format!(
                "初始化媒体探测引擎失败：{}",
                err.message
            )));
        }
        Ok(Self {
            api,
            handle,
            loaded: None,
        })
    }

    fn run(&mut self, rx: Receiver<Message>) {
        loop {
            match rx.recv() {
                Ok(Message::Inspect { media, reply }) => {
                    let _ = reply.send(self.inspect(&media));
                }
                Ok(Message::Snapshot {
                    media,
                    time_seconds,
                    output,
                    reply,
                }) => {
                    let _ = reply.send(self.snapshot(&media, time_seconds, &output));
                }
                Ok(Message::Shutdown { reply }) => {
                    let _ = reply.send(());
                    break;
                }
                Err(_) => break,
            }
        }
    }

    fn ensure_loaded(&mut self, media: &Path) -> Result<()> {
        if self.loaded.as_deref() == Some(media) {
            return Ok(());
        }
        self.loaded = None;
        let mpv_path = media.to_string_lossy().replace('\\', "/");
        self.api
            .command(self.handle, &["loadfile", &mpv_path, "replace"])
            .map_err(|err| err.into_player_error("loadfile（媒体探测）"))?;
        if !self.wait_event(MPV_EVENT_FILE_LOADED, EVENT_TIMEOUT, false) {
            return Err(PlayerError::MpvInit("媒体探测加载超时".to_owned()));
        }
        // 等首帧/首段解复用就绪：部分容器（mp4 的音频参数）在 FILE_LOADED 后才填充。
        self.wait_event(MPV_EVENT_PLAYBACK_RESTART, Duration::from_secs(2), false);
        self.loaded = Some(media.to_path_buf());
        Ok(())
    }

    fn inspect(&mut self, media: &Path) -> Result<MediaInfo> {
        self.ensure_loaded(media)?;
        let mut info = MediaInfo::default();
        if let Ok(Some(duration)) = properties::get_double(&self.api, self.handle, "duration") {
            if duration.is_finite() && duration > 0.0 {
                info.duration_ms = Some((duration * 1000.0).round() as i64);
            }
        }
        // 容器用扩展名作为短标签（mp4 的 `file-format` 会返回一长串兼容格式列表）；缺失时退回 mpv 值。
        info.container = media
            .extension()
            .and_then(|ext| ext.to_str())
            .map(str::trim)
            .filter(|ext| !ext.is_empty() && ext.len() <= 5)
            .map(str::to_ascii_uppercase)
            .or_else(|| {
                properties::get_string(&self.api, self.handle, "file-format")
                    .ok()
                    .flatten()
                    .map(|raw| raw.to_ascii_uppercase())
            });
        info.video_codec = properties::get_string(&self.api, self.handle, "video-format")
            .ok()
            .flatten()
            .or_else(|| {
                properties::get_string(&self.api, self.handle, "video-codec")
                    .ok()
                    .flatten()
            });
        info.audio_codec = properties::get_string(&self.api, self.handle, "audio-codec-name")
            .ok()
            .flatten()
            .or_else(|| {
                properties::get_string(&self.api, self.handle, "audio-codec")
                    .ok()
                    .flatten()
            });
        info.fps = properties::get_double(&self.api, self.handle, "container-fps")
            .ok()
            .flatten()
            .filter(|value| value.is_finite() && *value > 0.0);
        if let Ok(NodeValue::Map(_)) = properties::get_node(&self.api, self.handle, "video-params")
        {
            if let Ok(node) = properties::get_node(&self.api, self.handle, "video-params") {
                info.width = node
                    .get("w")
                    .and_then(NodeValue::as_i64)
                    .map(|value| value.max(0) as u32);
                info.height = node
                    .get("h")
                    .and_then(NodeValue::as_i64)
                    .map(|value| value.max(0) as u32);
            }
        }
        let read_channels = || {
            properties::get_node(&self.api, self.handle, "audio-params")
                .ok()
                .and_then(|node| node.get("channel-count").and_then(NodeValue::as_i64))
                .map(|value| value.max(0) as u32)
        };
        info.audio_channels = read_channels();
        if info.audio_channels.is_none() && info.audio_codec.is_some() {
            let deadline = Instant::now() + Duration::from_millis(450);
            while Instant::now() < deadline && info.audio_channels.is_none() {
                thread::sleep(Duration::from_millis(30));
                info.audio_channels = read_channels();
            }
        }
        Ok(info)
    }

    fn snapshot(&mut self, media: &Path, time_seconds: f64, output: &Path) -> Result<()> {
        self.ensure_loaded(media)?;
        let target = format!("{time_seconds:.3}");
        self.api
            .command(self.handle, &["seek", &target, "absolute+exact"])
            .map_err(|err| err.into_player_error("seek（缩略图）"))?;
        if !self.wait_event(MPV_EVENT_PLAYBACK_RESTART, EVENT_TIMEOUT, true) {
            return Err(PlayerError::MpvInit("缩略图定位超时".to_owned()));
        }
        let _ = std::fs::remove_file(output);
        let shot = output.to_string_lossy().replace('\\', "/");
        self.api
            .command(self.handle, &["screenshot-to-file", &shot, "video"])
            .map_err(|err| err.into_player_error("screenshot-to-file（缩略图）"))?;
        if !output.is_file() {
            // 某些情况下截图命令返回后文件尚未落盘，稍等片刻再确认。
            for _ in 0..20 {
                if output.is_file() {
                    break;
                }
                thread::sleep(Duration::from_millis(25));
            }
        }
        if !output.is_file() {
            return Err(PlayerError::MpvInit("缩略图未生成".to_owned()));
        }
        Ok(())
    }

    /// 等待指定事件。`loadfile ... replace` 时 mpv 会先为旧文件发 `END_FILE`，
    /// 加载新文件阶段必须忽略它（只能等超时），否则第二个文件起会全部报「加载超时」。
    fn wait_event(&self, wanted: i32, timeout: Duration, end_file_is_failure: bool) -> bool {
        let start = Instant::now();
        loop {
            let remaining = timeout.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                return false;
            }
            let slice = remaining.as_secs_f64().min(0.05);
            let event = self.api.wait_event(self.handle, slice);
            if event.event_id == MPV_EVENT_NONE {
                continue;
            }
            if event.event_id == wanted {
                return true;
            }
            if end_file_is_failure && event.event_id == MPV_EVENT_END_FILE {
                return false;
            }
        }
    }

    fn shutdown(&mut self) {
        self.api.terminate_destroy(self.handle);
    }
}
