//! 进度条拖动预览帧：独立的无窗口 libmpv 句柄按时间点 seek 并导出缩放后的 JPEG。
//!
//! 主页面的 libmpv 被渲染到 DirectComposition，拖动进度条时不能拿它做试探性 seek
//! （会打断播放）；这里复用同一个 DLL 启动一个 `vo=null` 的无窗口句柄：
//! - 只在独立工作线程里访问这个句柄（满足 libmpv 单线程 wait_event 约束）；
//! - 输出经 `vf=scale=320:-2` 缩小后再截图，单帧只有几 KB；
//! - 连续拖动期间复用已加载的文件，空闲约 700ms 自动 `stop` 释放文件句柄。

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::error::{PlayerError, Result};

use super::ffi::{
    MpvApi, RawMpvHandle, MPV_EVENT_END_FILE, MPV_EVENT_FILE_LOADED, MPV_EVENT_NONE,
    MPV_EVENT_PLAYBACK_RESTART,
};

/// 预览图宽度（高度按视频比例自动取偶数）；进度条小窗显示约 220px 宽，足够清晰。
const THUMBNAIL_SCALE: &str = "320:-2";
const IDLE_UNLOAD: Duration = Duration::from_millis(700);
const EVENT_TIMEOUT: Duration = Duration::from_secs(5);

enum Message {
    Snapshot {
        media: PathBuf,
        time_seconds: f64,
        exact: bool,
        reply: SyncSender<Result<Vec<u8>>>,
    },
    Shutdown {
        reply: SyncSender<()>,
    },
}

/// 进度条预览帧生成器（线程安全：请求经通道串行交给单个工作线程）。
pub struct MpvThumbnailer {
    tx: Mutex<Option<Sender<Message>>>,
    join: Mutex<Option<JoinHandle<()>>>,
    shot_path: PathBuf,
}

impl MpvThumbnailer {
    /// 用与主引擎相同的 `libmpv-2.dll` 启动预览工作线程。
    pub fn new(dll_path: &Path) -> Result<Self> {
        let api = MpvApi::load(dll_path)?;
        let shot_path =
            std::env::temp_dir().join(format!("hashita-preview-{}.jpg", std::process::id()));
        let worker_shot = shot_path.clone();
        let (tx, rx) = mpsc::channel::<Message>();
        let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<()>>(1);
        let join = thread::Builder::new()
            .name("mpv-thumbnail".to_owned())
            .spawn(move || match ThumbWorker::new(api, worker_shot) {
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
            .map_err(|err| PlayerError::MpvInit(format!("创建预览帧线程失败：{err}")))?;
        match ready_rx.recv() {
            Ok(Ok(())) => Ok(Self {
                tx: Mutex::new(Some(tx)),
                join: Mutex::new(Some(join)),
                shot_path,
            }),
            Ok(Err(err)) => {
                let _ = join.join();
                Err(err)
            }
            Err(_) => {
                let _ = join.join();
                Err(PlayerError::MpvInit("预览帧线程启动失败".to_owned()))
            }
        }
    }

    /// 截取 `media` 在 `time_seconds` 处的画面（JPEG 字节）。
    ///
    /// `exact` 为真时精确解码到目标时间；为假时只跳到目标前的最近关键帧（快速预览）。
    pub fn snapshot(&self, media: &Path, time_seconds: f64, exact: bool) -> Result<Vec<u8>> {
        if !media.is_file() {
            return Err(PlayerError::MediaNotFound(media.to_path_buf()));
        }
        if !time_seconds.is_finite() || time_seconds < 0.0 {
            return Err(PlayerError::MpvInvalidArgument(
                "预览帧时间必须是非负有限秒数".to_owned(),
            ));
        }
        let sender = {
            let guard = self.tx.lock().map_err(|_| PlayerError::LockPoisoned)?;
            guard.clone().ok_or(PlayerError::MpvShutdown)?
        };
        let (reply_tx, reply_rx) = mpsc::sync_channel::<Result<Vec<u8>>>(1);
        sender
            .send(Message::Snapshot {
                media: media.to_path_buf(),
                time_seconds,
                exact,
                reply: reply_tx,
            })
            .map_err(|_| PlayerError::MpvShutdown)?;
        reply_rx
            .recv_timeout(Duration::from_secs(10))
            .map_err(|_| PlayerError::MpvInit("预览帧请求超时".to_owned()))?
    }
}

impl Drop for MpvThumbnailer {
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
        let _ = std::fs::remove_file(&self.shot_path);
    }
}

struct ThumbWorker {
    api: Arc<MpvApi>,
    handle: RawMpvHandle,
    loaded: Option<PathBuf>,
    shot_path: PathBuf,
}

impl ThumbWorker {
    fn new(api: Arc<MpvApi>, shot_path: PathBuf) -> Result<Self> {
        let handle = api.create_handle()?;
        let options: [(&str, &str); 20] = [
            ("config", "no"),
            ("terminal", "no"),
            ("msg-level", "all=error"),
            ("vo", "null"),
            ("ao", "null"),
            ("idle", "yes"),
            ("pause", "yes"),
            ("keep-open", "no"),
            ("hwdec", "no"),
            ("vd-lavc-threads", "4"),
            ("demuxer-max-bytes", "16MiB"),
            ("cache", "no"),
            ("osc", "no"),
            ("input-default-bindings", "no"),
            ("input-vo-keyboard", "no"),
            ("input-cursor", "no"),
            ("sub-auto", "no"),
            ("vf", THUMBNAIL_SCALE),
            ("screenshot-format", "jpg"),
            ("screenshot-jpeg-quality", "80"),
        ];
        for (name, value) in options {
            if let Err(err) = api.set_option(handle, name, value) {
                tracing::debug!(option = name, error = %err.message, "设置预览帧选项失败");
            }
        }
        if let Err(err) = api.initialize_handle(handle) {
            api.terminate_destroy(handle);
            return Err(PlayerError::MpvInit(format!(
                "初始化预览帧引擎失败：{}",
                err.message
            )));
        }
        Ok(Self {
            api,
            handle,
            loaded: None,
            shot_path,
        })
    }

    fn run(&mut self, rx: Receiver<Message>) {
        loop {
            match rx.recv_timeout(IDLE_UNLOAD) {
                Ok(Message::Snapshot {
                    media,
                    time_seconds,
                    exact,
                    reply,
                }) => {
                    let _ = reply.send(self.snapshot(&media, time_seconds, exact));
                }
                Ok(Message::Shutdown { reply }) => {
                    let _ = reply.send(());
                    break;
                }
                Err(RecvTimeoutError::Timeout) => {
                    // 拖动停止后卸载文件，避免预览句柄长期占用媒体文件。
                    if self.loaded.take().is_some() {
                        let _ = self.api.command(self.handle, &["stop"]);
                    }
                }
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    }

    fn snapshot(&mut self, media: &Path, time_seconds: f64, exact: bool) -> Result<Vec<u8>> {
        if self.loaded.as_deref() != Some(media) {
            self.loaded = None;
            let mpv_path = media.to_string_lossy().replace('\\', "/");
            self.api
                .command(self.handle, &["loadfile", &mpv_path, "replace"])
                .map_err(|err| err.into_player_error("loadfile（预览帧）"))?;
            if !self.wait_event(MPV_EVENT_FILE_LOADED, EVENT_TIMEOUT, false) {
                return Err(PlayerError::MpvInit("预览帧加载媒体超时".to_owned()));
            }
            // 先消费首次出画通知，确保后面的 seek 等待的是新位置而不是这次。
            self.wait_event(MPV_EVENT_PLAYBACK_RESTART, Duration::from_secs(2), false);
            self.loaded = Some(media.to_path_buf());
        }

        let target = format!("{time_seconds:.3}");
        let seek_mode = if exact {
            "absolute+exact"
        } else {
            "absolute+keyframes"
        };
        self.api
            .command(self.handle, &["seek", &target, seek_mode])
            .map_err(|err| err.into_player_error("seek（预览帧）"))?;
        if !self.wait_event(MPV_EVENT_PLAYBACK_RESTART, EVENT_TIMEOUT, true) {
            return Err(PlayerError::MpvInit("预览帧定位超时".to_owned()));
        }

        let _ = std::fs::remove_file(&self.shot_path);
        let shot = self.shot_path.to_string_lossy().replace('\\', "/");
        self.api
            .command(self.handle, &["screenshot-to-file", &shot, "video"])
            .map_err(|err| err.into_player_error("screenshot-to-file（预览帧）"))?;
        let bytes = std::fs::read(&self.shot_path)
            .map_err(|err| PlayerError::MpvInit(format!("读取预览帧失败：{err}")))?;
        let _ = std::fs::remove_file(&self.shot_path);
        if bytes.is_empty() {
            return Err(PlayerError::MpvInit("预览帧为空".to_owned()));
        }
        Ok(bytes)
    }

    /// `loadfile ... replace` 会先为旧文件发 `END_FILE`，换文件阶段不能把它当失败。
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
        let _ = std::fs::remove_file(&self.shot_path);
    }
}
