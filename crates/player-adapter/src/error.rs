use std::path::PathBuf;

use thiserror::Error;

pub type Result<T> = std::result::Result<T, PlayerError>;

#[derive(Debug, Error)]
pub enum PlayerError {
    #[error("尚未配置外部播放器")]
    NotConfigured,

    #[error("播放器不可用：{path}（{reason}）")]
    InvalidPlayer { path: PathBuf, reason: String },

    #[error("媒体文件不存在：{0}")]
    MediaNotFound(PathBuf),

    #[error("未找到 .{0} 文件类型的系统默认打开方式，请在设置里指定播放器")]
    DefaultHandlerNotFound(String),

    #[error("启动播放器失败：{path}（{reason}）")]
    Spawn { path: PathBuf, reason: String },

    #[error("当前播放器后端不支持 {0}")]
    Unsupported(&'static str),

    /// libmpv 动态库缺失、版本不符或缺少必要符号。
    #[error("内嵌播放引擎不可用：{0}")]
    MpvUnavailable(String),

    /// libmpv 创建/初始化失败。
    #[error("内嵌播放引擎初始化失败：{0}")]
    MpvInit(String),

    /// libmpv 命令或属性调用失败。
    #[error("内嵌播放操作失败（{op}）：{message}（错误码 {code}）")]
    MpvCall {
        op: String,
        code: i32,
        message: String,
    },

    #[error("播放器参数无效：{0}")]
    MpvInvalidArgument(String),

    #[error("当前没有正在播放的媒体")]
    MpvNotPlaying,

    #[error("内嵌播放引擎已关闭")]
    MpvShutdown,

    #[error("字幕文件不存在：{0}")]
    SubtitleNotFound(PathBuf),

    /// 仍有渲染器挂载在引擎上，需先释放渲染上下文（否则会违反 libmpv render API 生命周期）。
    #[error("渲染资源仍在使用，需先释放渲染器")]
    RenderAttached,

    /// D3D11 / DXGI / DirectComposition 渲染失败。
    #[error("播放渲染失败：{0}")]
    Render(String),

    #[error("播放会话表不可用")]
    LockPoisoned,

    #[error("进度写入失败：{0}")]
    Core(#[from] library_core::CoreError),
}

impl PlayerError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured => "player_not_configured",
            Self::InvalidPlayer { .. } => "player_invalid",
            Self::MediaNotFound(_) => "media_not_found",
            Self::DefaultHandlerNotFound(_) => "player_default_handler_not_found",
            Self::Spawn { .. } => "player_spawn_failed",
            Self::Unsupported(_) => "player_unsupported",
            Self::MpvUnavailable(_) => "player_mpv_unavailable",
            Self::MpvInit(_) => "player_mpv_init_failed",
            Self::MpvCall { .. } => "player_command_failed",
            Self::MpvInvalidArgument(_) => "player_invalid_argument",
            Self::MpvNotPlaying => "player_not_playing",
            Self::MpvShutdown => "player_shutdown",
            Self::SubtitleNotFound(_) => "player_subtitle_not_found",
            Self::RenderAttached => "player_render_in_use",
            Self::Render(_) => "player_render_error",
            Self::LockPoisoned => "internal_error",
            Self::Core(err) => err.code(),
        }
    }
}
