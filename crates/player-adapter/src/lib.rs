//! 播放器后端抽象（ADR-002）、外部播放器适配、播放会话进度估算，以及 libmpv 内嵌播放引擎。
//!
//! 依赖规则：只依赖 library-core（ProgressRepository / EventPublisher / 事件类型）。
//! 外部播放器链路继续通过 `Player` 与 `PlayerBackend` 使用；
//! 内嵌播放引擎由 `engines::mpv::{MpvEngine, MpvRenderer}` 提供，业务分发在后续阶段接入。

mod backend;
#[cfg(windows)]
mod embedded;
pub mod engines;
mod error;
mod external;
/// PotPlayer 播放状态读取（Windows 专用）。公开以便诊断与集成测试。
#[cfg(windows)]
pub mod potplayer;
mod session;
mod system;

pub use backend::{ActiveSession, PlayerBackend, PlayerState, PlayingSession};
pub use error::{PlayerError, Result};
pub use external::{build_arguments, ExternalPlayerAdapter, FILE_PLACEHOLDER, SECONDS_PLACEHOLDER};
#[cfg(windows)]
pub use potplayer::{is_potplayer, PlaybackState};
pub use session::Player;
pub use system::SystemDefaultPlayer;

#[cfg(windows)]
pub use embedded::{EmbeddedMpvAdapter, EMBEDDED_PID};
#[cfg(windows)]
pub use engines::mpv::{
    resolve_libmpv_path, CompositionHost, FileInspector, MediaInfo, MpvChapter, MpvConfig,
    MpvEngine, MpvEvent, MpvRenderer, MpvState, MpvStats, MpvStatus, MpvThumbnailer,
    PlaybackEndReason, RenderWake, TrackInfo, TrackKind,
};
