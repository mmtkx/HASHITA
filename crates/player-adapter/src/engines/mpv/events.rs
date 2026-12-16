//! 引擎对外事件与前端通知线程（节流/去重，不阻塞 libmpv 事件线程）。

use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use tokio::sync::broadcast;

use super::tracks::TrackInfo;

/// 播放时间事件的最小间隔；进度写库是 1 秒级，250ms 足够界面跟手且不刷爆 IPC。
const TIME_EVENT_INTERVAL: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackEndReason {
    Eof,
    Stop,
    Quit,
    Error,
    Redirect,
    Unknown,
}

/// 引擎事件。由独立通知线程广播给订阅者（`MpvEngine::subscribe`）。
type TracksSnapshotKey = (Vec<TrackInfo>, Option<i64>, Option<i64>, Option<i64>);

#[derive(Debug, Clone, PartialEq)]
pub enum MpvEvent {
    /// mpv 开始加载文件（`MPV_EVENT_START_FILE`）。
    FileLoading {
        path: String,
    },
    /// 文件头解析完成、开始解码（`MPV_EVENT_FILE_LOADED`）。
    FileLoaded {
        path: String,
        duration_seconds: Option<f64>,
    },
    /// 播放位置变化（节流到约 200ms）。
    TimeChanged {
        position_seconds: f64,
        duration_seconds: Option<f64>,
    },
    PausedChanged {
        paused: bool,
    },
    /// 播放终止：EOF / 主动 stop / 错误 / 退出等。
    PlaybackEnded {
        reason: PlaybackEndReason,
    },
    /// 播放错误（通常随后跟一条 `PlaybackEnded(Error)`）。
    Error {
        message: String,
        path: Option<String>,
    },
    /// 轨道列表或选中状态变化。
    TracksChanged {
        tracks: Vec<TrackInfo>,
        audio_track_id: Option<i64>,
        subtitle_track_id: Option<i64>,
        video_track_id: Option<i64>,
    },
}

/// 内部通知消息：除普通事件外提供显式停止哨兵，避免通知线程阻塞在空队列上。
pub(crate) enum EngineNotice {
    Event(MpvEvent),
    Stop,
}

fn emit(tx: &broadcast::Sender<MpvEvent>, event: MpvEvent) {
    // 没有订阅者时 send 返回 Err，事件直接丢弃，不影响播放。
    let _ = tx.send(event);
}

fn flush_time(
    pending: &mut Option<MpvEvent>,
    last_emit: &mut Instant,
    tx: &broadcast::Sender<MpvEvent>,
) {
    if let Some(event) = pending.take() {
        emit(tx, event);
        *last_emit = Instant::now();
    }
}

/// 前端事件通知线程：专责节流与去重，mpv 事件线程只做非阻塞发送。
pub(crate) fn spawn_notifier(
    rx: Receiver<EngineNotice>,
    tx: broadcast::Sender<MpvEvent>,
) -> std::io::Result<JoinHandle<()>> {
    thread::Builder::new()
        .name("mpv-notify".to_owned())
        .spawn(move || {
            let mut pending_time: Option<MpvEvent> = None;
            // 初始置为足够久之前，首个时间事件立即发出。
            let mut last_time_emit = Instant::now()
                .checked_sub(TIME_EVENT_INTERVAL)
                .unwrap_or_else(Instant::now);
            let mut last_paused: Option<bool> = None;
            let mut last_tracks: Option<TracksSnapshotKey> = None;

            loop {
                let notice = if pending_time.is_some() {
                    let wait = TIME_EVENT_INTERVAL.saturating_sub(last_time_emit.elapsed());
                    if wait.is_zero() {
                        flush_time(&mut pending_time, &mut last_time_emit, &tx);
                        continue;
                    }
                    match rx.recv_timeout(wait) {
                        Ok(notice) => Some(notice),
                        Err(RecvTimeoutError::Timeout) => {
                            flush_time(&mut pending_time, &mut last_time_emit, &tx);
                            continue;
                        }
                        Err(RecvTimeoutError::Disconnected) => {
                            flush_time(&mut pending_time, &mut last_time_emit, &tx);
                            break;
                        }
                    }
                } else {
                    match rx.recv() {
                        Ok(notice) => Some(notice),
                        Err(_) => break,
                    }
                };

                let Some(notice) = notice else {
                    continue;
                };
                match notice {
                    EngineNotice::Stop => {
                        flush_time(&mut pending_time, &mut last_time_emit, &tx);
                        break;
                    }
                    EngineNotice::Event(event) => match event {
                        MpvEvent::TimeChanged { .. } => {
                            pending_time = Some(event);
                            if last_time_emit.elapsed() >= TIME_EVENT_INTERVAL {
                                flush_time(&mut pending_time, &mut last_time_emit, &tx);
                            }
                        }
                        MpvEvent::PausedChanged { paused } => {
                            flush_time(&mut pending_time, &mut last_time_emit, &tx);
                            if last_paused != Some(paused) {
                                last_paused = Some(paused);
                                emit(&tx, event);
                            }
                        }
                        MpvEvent::TracksChanged {
                            ref tracks,
                            audio_track_id,
                            subtitle_track_id,
                            video_track_id,
                        } => {
                            flush_time(&mut pending_time, &mut last_time_emit, &tx);
                            let key = (
                                tracks.clone(),
                                audio_track_id,
                                subtitle_track_id,
                                video_track_id,
                            );
                            if last_tracks.as_ref() != Some(&key) {
                                last_tracks = Some(key);
                                emit(&tx, event);
                            }
                        }
                        other => {
                            flush_time(&mut pending_time, &mut last_time_emit, &tx);
                            emit(&tx, other);
                        }
                    },
                }
            }
        })
}

/// 供引擎创建内部通知通道。
pub(crate) fn notice_channel() -> (Sender<EngineNotice>, Receiver<EngineNotice>) {
    mpsc::channel()
}
