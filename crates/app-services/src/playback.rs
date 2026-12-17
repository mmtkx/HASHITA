//! 内嵌播放后端的业务侧抽象。
//!
//! `Services` 只依赖这个接口：生产实现是 `player_adapter::EmbeddedMpvAdapter`，
//! 测试可注入假实现，验证播放模式分发、进度/会话与同步链路而无需真实 DLL/音频设备。

use std::path::Path;
use std::sync::Arc;

use player_adapter::{
    EmbeddedMpvAdapter, MpvConfig, MpvEngine, MpvEvent, MpvState, PlayerBackend,
    Result as PlayerResult, TrackInfo, TrackKind,
};
use tokio::sync::broadcast;

/// 业务层使用的内嵌播放器能力（含 `PlayerBackend`，供 `Player` 管理会话）。
pub trait EmbeddedPlayer: PlayerBackend + Send + Sync {
    fn subscribe_events(&self) -> broadcast::Receiver<MpvEvent>;
    /// 引擎句柄（供后续宿主挂载渲染器；未初始化时为 None）。
    fn engine_handle(&self) -> Option<Arc<MpvEngine>>;
    fn is_initialized(&self) -> bool;
    fn current_state(&self) -> Option<MpvState>;
    fn ensure_initialized(&self) -> PlayerResult<()>;

    fn play_resume(&self) -> PlayerResult<()>;
    fn pause_playback(&self) -> PlayerResult<()>;
    fn stop_playback(&self) -> PlayerResult<()>;
    fn seek_to(&self, seconds: f64) -> PlayerResult<()>;
    fn set_volume(&self, volume: f64) -> PlayerResult<()>;
    fn set_mute(&self, muted: bool) -> PlayerResult<()>;
    fn set_speed(&self, speed: f64) -> PlayerResult<()>;
    fn set_fullscreen_flag(&self, enabled: bool) -> PlayerResult<()>;
    fn list_tracks(&self) -> PlayerResult<Vec<TrackInfo>>;
    fn select_track_kind(&self, kind: TrackKind, track_id: Option<i64>) -> PlayerResult<()>;
    fn add_subtitle_file(&self, path: &Path) -> PlayerResult<()>;
    /// 在引擎初始化前注入启动配置（播放器设置中心持久化的选项）；已初始化后为空操作。
    fn configure(&self, _config: MpvConfig) {}
    fn shutdown(&self);
}

impl EmbeddedPlayer for EmbeddedMpvAdapter {
    fn subscribe_events(&self) -> broadcast::Receiver<MpvEvent> {
        EmbeddedMpvAdapter::subscribe_events(self)
    }

    fn engine_handle(&self) -> Option<Arc<MpvEngine>> {
        EmbeddedMpvAdapter::engine_handle(self)
    }

    fn is_initialized(&self) -> bool {
        EmbeddedMpvAdapter::is_initialized(self)
    }

    fn current_state(&self) -> Option<MpvState> {
        EmbeddedMpvAdapter::current_state(self)
    }

    fn ensure_initialized(&self) -> PlayerResult<()> {
        EmbeddedMpvAdapter::ensure_initialized(self)
    }

    fn play_resume(&self) -> PlayerResult<()> {
        EmbeddedMpvAdapter::play_resume(self)
    }

    fn pause_playback(&self) -> PlayerResult<()> {
        EmbeddedMpvAdapter::pause_playback(self)
    }

    fn stop_playback(&self) -> PlayerResult<()> {
        EmbeddedMpvAdapter::stop_playback(self)
    }

    fn seek_to(&self, seconds: f64) -> PlayerResult<()> {
        EmbeddedMpvAdapter::seek_to(self, seconds)
    }

    fn set_volume(&self, volume: f64) -> PlayerResult<()> {
        EmbeddedMpvAdapter::set_volume(self, volume)
    }

    fn set_mute(&self, muted: bool) -> PlayerResult<()> {
        EmbeddedMpvAdapter::set_mute(self, muted)
    }

    fn set_speed(&self, speed: f64) -> PlayerResult<()> {
        EmbeddedMpvAdapter::set_speed(self, speed)
    }

    fn set_fullscreen_flag(&self, enabled: bool) -> PlayerResult<()> {
        EmbeddedMpvAdapter::set_fullscreen_flag(self, enabled)
    }

    fn list_tracks(&self) -> PlayerResult<Vec<TrackInfo>> {
        EmbeddedMpvAdapter::list_tracks(self)
    }

    fn select_track_kind(&self, kind: TrackKind, track_id: Option<i64>) -> PlayerResult<()> {
        EmbeddedMpvAdapter::select_track_kind(self, kind, track_id)
    }

    fn add_subtitle_file(&self, path: &Path) -> PlayerResult<()> {
        EmbeddedMpvAdapter::add_subtitle_file(self, path)
    }

    fn configure(&self, config: MpvConfig) {
        EmbeddedMpvAdapter::configure(self, config);
    }

    fn shutdown(&self) {
        EmbeddedMpvAdapter::shutdown(self);
    }
}

/// 当前内嵌播放会话的业务标识（用于统一事件与下一集/上一集推导）。
#[derive(Debug, Clone)]
pub struct EmbeddedSessionInfo {
    pub item_id: String,
    pub episode: u32,
    pub file_name: String,
}
