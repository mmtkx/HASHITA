//! 内嵌 libmpv 播放后端适配器。
//!
//! 把 `engines::mpv::MpvEngine` 适配为现有 [`PlayerBackend`]，让 `Player` / `Services` 的
//! 播放会话、进度写入、续播与自动连播继续走同一套逻辑：
//! - 内嵌引擎没有独立进程，以保留会话 pid `0` 标记；
//! - 会话存活由引擎状态（Opening / Playing / Paused）判断，不走进程表；
//! - 控制命令（暂停/继续/seek/音量/倍速/轨道/字幕）通过独立方法暴露，由上层统一命令调用；
//! - 引擎事件经广播转发给业务层（统一事件、进度收尾），不阻塞引擎线程。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

use tokio::sync::broadcast;

use crate::backend::{PlayerBackend, PlayerState};
use crate::engines::mpv::{
    MpvConfig, MpvEngine, MpvEvent, MpvState, PlaybackEndReason, TrackInfo, TrackKind,
};
use crate::error::{PlayerError, Result};

/// 内嵌播放器使用的保留会话 pid（`Player` 的会话表和现有 DTO 允许为 0）。
pub const EMBEDDED_PID: u32 = 0;

/// 内嵌 libmpv 播放后端：按需初始化引擎（外部播放器模式下不会加载 DLL）。
pub struct EmbeddedMpvAdapter {
    /// 启动配置；`configure` 可在引擎首次初始化前替换（加载已保存的播放器设置）。
    config: Mutex<MpvConfig>,
    engine: Mutex<Option<Arc<MpvEngine>>>,
    forwarder: Mutex<Option<JoinHandle<()>>>,
    events: broadcast::Sender<MpvEvent>,
    states: broadcast::Sender<PlayerState>,
    resume_applied: AtomicBool,
}

impl EmbeddedMpvAdapter {
    pub fn new(config: MpvConfig) -> Self {
        let (events, _) = broadcast::channel(256);
        let (states, _) = broadcast::channel(16);
        Self {
            config: Mutex::new(config),
            engine: Mutex::new(None),
            forwarder: Mutex::new(None),
            events,
            states,
            resume_applied: AtomicBool::new(false),
        }
    }

    pub fn is_initialized(&self) -> bool {
        self.engine
            .lock()
            .map(|guard| guard.is_some())
            .unwrap_or(false)
    }

    /// 替换引擎启动配置；只在引擎尚未初始化时生效（已运行的引擎通过属性即时更新设置）。
    ///
    /// 锁顺序与 `ensure_engine` 保持一致（先 engine 再 config），避免并发初始化/保存设置死锁。
    pub fn configure(&self, config: MpvConfig) {
        let Ok(engine_guard) = self.engine.lock() else {
            return;
        };
        if engine_guard.is_some() {
            return;
        }
        if let Ok(mut config_guard) = self.config.lock() {
            *config_guard = config;
        }
    }

    /// 当前引擎句柄（供后续宿主挂载渲染器；未初始化时为 None）。
    pub fn engine_handle(&self) -> Option<Arc<MpvEngine>> {
        self.engine.lock().ok().and_then(|guard| guard.clone())
    }

    /// 当前状态快照；引擎尚未初始化时返回 None。
    pub fn current_state(&self) -> Option<MpvState> {
        let engine = self.engine_handle()?;
        engine.get_state().ok()
    }

    /// 订阅引擎事件流；通道在适配器创建时即存在，可先订阅再触发首次播放。
    pub fn subscribe_events(&self) -> broadcast::Receiver<MpvEvent> {
        self.events.subscribe()
    }

    fn ensure_engine(&self) -> Result<Arc<MpvEngine>> {
        let mut guard = self.engine.lock().map_err(|_| PlayerError::LockPoisoned)?;
        if let Some(engine) = guard.as_ref() {
            return Ok(Arc::clone(engine));
        }
        let config = self
            .config
            .lock()
            .map_err(|_| PlayerError::LockPoisoned)?
            .clone();
        let engine = Arc::new(MpvEngine::new(config)?);
        let mut receiver = engine.subscribe();
        let events = self.events.clone();
        let states = self.states.clone();
        let join = thread::Builder::new()
            .name("embedded-events".to_owned())
            .spawn(move || loop {
                match receiver.blocking_recv() {
                    Ok(event) => {
                        match &event {
                            MpvEvent::FileLoaded { .. } => {
                                let _ = states.send(PlayerState::Playing);
                            }
                            MpvEvent::PlaybackEnded { .. } => {
                                let _ = states.send(PlayerState::Stopped);
                            }
                            _ => {}
                        }
                        let _ = events.send(event);
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(skipped, "内嵌播放器事件转发落后，已跳过部分事件");
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            })
            .map_err(|err| PlayerError::MpvInit(format!("创建事件转发线程失败：{err}")))?;
        *guard = Some(Arc::clone(&engine));
        if let Ok(mut forwarder) = self.forwarder.lock() {
            *forwarder = Some(join);
        }
        Ok(engine)
    }

    /// 显式初始化引擎（例如设置页/宿主提前准备渲染器）。
    pub fn ensure_initialized(&self) -> Result<()> {
        self.ensure_engine().map(|_| ())
    }

    fn require_engine(&self) -> Result<Arc<MpvEngine>> {
        self.engine_handle().ok_or(PlayerError::MpvNotPlaying)
    }

    pub fn play_resume(&self) -> Result<()> {
        self.require_engine()?.play()
    }

    pub fn pause_playback(&self) -> Result<()> {
        self.require_engine()?.pause()
    }

    pub fn stop_playback(&self) -> Result<()> {
        self.require_engine()?.stop()
    }

    pub fn seek_to(&self, seconds: f64) -> Result<()> {
        self.require_engine()?.seek(seconds)
    }

    pub fn set_volume(&self, volume: f64) -> Result<()> {
        self.require_engine()?.set_volume(volume)
    }

    pub fn set_mute(&self, muted: bool) -> Result<()> {
        self.require_engine()?.set_mute(muted)
    }

    pub fn set_speed(&self, speed: f64) -> Result<()> {
        self.require_engine()?.set_speed(speed)
    }

    pub fn set_fullscreen_flag(&self, enabled: bool) -> Result<()> {
        self.require_engine()?.set_fullscreen(enabled)
    }

    pub fn list_tracks(&self) -> Result<Vec<TrackInfo>> {
        self.require_engine()?.list_tracks()
    }

    pub fn select_track_kind(&self, kind: TrackKind, track_id: Option<i64>) -> Result<()> {
        let engine = self.require_engine()?;
        match kind {
            TrackKind::Audio => engine.select_audio_track(track_id),
            TrackKind::Subtitle => engine.select_subtitle_track(track_id),
            TrackKind::Video => match track_id {
                Some(id) => engine.select_track(TrackKind::Video, id),
                None => Err(PlayerError::MpvInvalidArgument(
                    "视频轨道不支持自动选择，请传入轨道 ID".to_owned(),
                )),
            },
            TrackKind::Unknown => Err(PlayerError::MpvInvalidArgument("未知轨道类型".to_owned())),
        }
    }

    pub fn add_subtitle_file(&self, path: &Path) -> Result<()> {
        self.require_engine()?.add_subtitle(path)
    }

    /// 释放内嵌引擎（停止播放、销毁 libmpv 线程与资源）。幂等。
    ///
    /// 若后续挂载了渲染器，需要先释放渲染器；否则 shutdown 返回 `RenderAttached` 并保留引擎。
    pub fn shutdown(&self) {
        let engine = self.engine.lock().ok().and_then(|mut guard| guard.take());
        let Some(engine) = engine else {
            return;
        };
        let renderer_attached = engine.shutdown().is_err();
        drop(engine);
        if !renderer_attached {
            if let Some(join) = self
                .forwarder
                .lock()
                .ok()
                .and_then(|mut guard| guard.take())
            {
                let _ = join.join();
            }
        }
    }
}

impl Drop for EmbeddedMpvAdapter {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl PlayerBackend for EmbeddedMpvAdapter {
    fn name(&self) -> &'static str {
        "embedded-mpv"
    }

    fn play(&self, uri: &Path, start_seconds: u64) -> Result<u32> {
        if !uri.is_file() {
            return Err(PlayerError::MediaNotFound(uri.to_path_buf()));
        }
        let engine = self.ensure_engine()?;
        engine.open(uri, start_seconds as f64)?;
        self.resume_applied
            .store(start_seconds > 0, Ordering::Release);
        Ok(EMBEDDED_PID)
    }

    fn pause(&self) -> Result<()> {
        self.pause_playback()
    }

    fn seek(&self, seconds: u64) -> Result<()> {
        self.seek_to(seconds as f64)
    }

    fn stop(&self) -> Result<()> {
        self.stop_playback()
    }

    fn get_position(&self, pid: u32) -> Result<Option<u64>> {
        if pid != EMBEDDED_PID {
            return Ok(None);
        }
        let Some(engine) = self.engine_handle() else {
            return Ok(None);
        };
        let state = engine.get_state()?;
        Ok(state
            .position_seconds
            .map(|seconds| seconds.max(0.0) as u64))
    }

    fn on_state_change(&self) -> broadcast::Receiver<PlayerState> {
        self.states.subscribe()
    }

    fn resume_applied(&self) -> bool {
        self.resume_applied.load(Ordering::Acquire)
    }

    fn uses_process_liveness(&self) -> bool {
        false
    }

    fn session_alive(&self, pid: u32) -> bool {
        if pid != EMBEDDED_PID {
            return false;
        }
        self.current_state()
            .map(|state| {
                matches!(
                    state.status,
                    crate::engines::mpv::MpvStatus::Opening
                        | crate::engines::mpv::MpvStatus::Playing
                        | crate::engines::mpv::MpvStatus::Paused
                )
            })
            .unwrap_or(false)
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
        let Some(state) = self.current_state() else {
            return "unknown";
        };
        match state.last_end_reason {
            Some(PlaybackEndReason::Eof) => "eof",
            Some(PlaybackEndReason::Stop) => "stop",
            Some(PlaybackEndReason::Quit) => "quit",
            Some(PlaybackEndReason::Error) => "error",
            Some(PlaybackEndReason::Redirect) => "redirect",
            Some(PlaybackEndReason::Unknown) | None => "unknown",
        }
    }
}
