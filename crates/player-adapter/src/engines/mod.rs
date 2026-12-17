//! 播放引擎实现。
//!
//! 现有 `ExternalPlayerAdapter` / `SystemDefaultPlayer` 位于 crate 根部，保持外部播放器链路不变；
//! 内嵌播放引擎放在这里，由上层通过 `MpvEngine` / `MpvRenderer` 使用。

#[cfg(windows)]
pub mod mpv;
