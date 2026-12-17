//! libmpv 0.42 内嵌播放引擎封装（Windows / D3D11 Render API）。
//!
//! 结构：
//! - `ffi`：动态加载 libmpv-2.dll、C ABI 声明与最小函数表；
//! - `properties`：属性读写、事件属性解码、`mpv_node` → `NodeValue`；
//! - `tracks`：轨道类型与 `track-list` 解析；
//! - `events`：对外事件、专用通知线程（节流/去重）；
//! - `engine`：`MpvEngine` 生命周期、控制线程、事件线程、状态快照；
//! - `render`：D3D11 Render API + Composition SwapChain + DirectComposition 渲染器。
//!
//! 不改变现有 `PlayerBackend` / `Player` / 外部播放器实现；上层切换与业务融合后续接入。

mod engine;
mod events;
mod ffi;
mod media_inspect;
mod properties;
mod render;
mod thumbnail;
mod tracks;

pub use engine::{
    resolve_libmpv_path, MpvChapter, MpvConfig, MpvEngine, MpvState, MpvStats, MpvStatus,
};
pub use events::{MpvEvent, PlaybackEndReason};
pub use media_inspect::{FileInspector, MediaInfo};
pub use render::{CompositionHost, MpvRenderer, RenderWake};
pub use thumbnail::MpvThumbnailer;
pub use tracks::{TrackInfo, TrackKind};
