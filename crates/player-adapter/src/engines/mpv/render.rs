//! D3D11 Render API + DXGI Composition SwapChain + DirectComposition 渲染器。
//!
//! 与阶段一确认的 B 方案一致：
//! - 宿主（Tauri + patched wry）在 UI 线程创建 `ID3D11Device` 与 DirectComposition 树，
//!   并提供 `root` / `webview_visual`；
//! - `MpvRenderer::new` 必须在同一 UI/合成线程调用：创建 `IDXGISwapChain1`（Composition SwapChain）、
//!   视频 visual（插在 `webview_visual` 下方）、`mpv_render_context`（API type = d3d11）；
//! - `render()` 由宿主在收到唤醒消息后调用：mpv 直接渲染进 SwapChain backbuffer 后 Present，
//!   应用侧零拷贝、无 CPU 回读；
//! - 只有创建渲染器的线程可以调用 `render` / `resize` / `detach`，跨线程调用会返回错误。

use std::cell::RefCell;
use std::ffi::{c_int, c_void};
use std::marker::PhantomData;
use std::ptr;
use std::sync::Arc;
use std::thread::ThreadId;

use windows::core::Interface;
use windows::Win32::Graphics::Direct3D11::{ID3D11Device, ID3D11Texture2D};
use windows::Win32::Graphics::DirectComposition::{
    IDCompositionDesktopDevice, IDCompositionVisual,
};
use windows::Win32::Graphics::Dxgi::Common::{
    DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_UNKNOWN,
    DXGI_SAMPLE_DESC,
};
use windows::Win32::Graphics::Dxgi::{
    CreateDXGIFactory1, IDXGIFactory2, IDXGIOutput, IDXGISwapChain1, DXGI_PRESENT,
    DXGI_SCALING_STRETCH, DXGI_SWAP_CHAIN_DESC1, DXGI_SWAP_CHAIN_FLAG,
    DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, DXGI_USAGE_RENDER_TARGET_OUTPUT,
};
use windows_numerics::Matrix3x2;

use crate::error::{PlayerError, Result};

use super::engine::MpvEngine;
use super::ffi::{
    MpvApi, MpvD3d11Fbo, MpvD3d11InitParams, MpvRenderContextPtr, MpvRenderParam,
    MPV_RENDER_PARAM_API_TYPE, MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME, MPV_RENDER_PARAM_D3D11_FBO,
    MPV_RENDER_PARAM_D3D11_INIT_PARAMS, MPV_RENDER_PARAM_INVALID, MPV_RENDER_UPDATE_FRAME,
};

/// 宿主提供的合成资源（同一 D3D11 设备上的 DirectComposition 树）。
///
/// 所有类型与 Tauri/Wry 使用的 windows 0.62 相同；由宿主在 UI 线程创建并传入。
pub struct CompositionHost {
    pub device: ID3D11Device,
    pub dcomp: IDCompositionDesktopDevice,
    pub root: IDCompositionVisual,
    /// WebView2 视觉子树；视频 visual 会插入在它下方，保证 React UI 覆盖在视频之上。
    pub webview_visual: IDCompositionVisual,
    pub width: u32,
    pub height: u32,
}

/// mpv 渲染更新回调的唤醒函数：由 mpv 内部线程调用，必须非阻塞且线程安全。
/// 通常实现为向宿主窗口 `PostMessageW(WM_APP + n)` 或注册到 UI 消息循环。
pub type RenderWake = Arc<dyn Fn() + Send + Sync + 'static>;

struct UpdateContext {
    wake: RenderWake,
}

/// SAFETY: 回调上下文指向的 `UpdateContext` 在 `mpv_render_context_free` 之后才释放。
unsafe extern "C" fn on_render_update(ctx: *mut c_void) {
    if ctx.is_null() {
        return;
    }
    let ctx = unsafe { &*(ctx as *const UpdateContext) };
    // 不允许 panic 穿过 FFI 边界。
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (ctx.wake)()));
    if result.is_err() {
        tracing::warn!("播放器渲染唤醒回调发生 panic，已忽略");
    }
}

struct RenderInner {
    api: Arc<MpvApi>,
    rctx: MpvRenderContextPtr,
    update_ctx: *mut UpdateContext,
    swapchain: IDXGISwapChain1,
    video_visual: IDCompositionVisual,
    dcomp: IDCompositionDesktopDevice,
    root: IDCompositionVisual,
    /// 持有 device 引用，避免宿主先释放设备导致 swapchain / mpv 引用悬空。
    _device: ID3D11Device,
    size: (u32, u32),
    /// 当前 visual 上应用的临时拉伸比例；`None` 表示 1:1 显示（矩阵为单位阵）。
    stretch: Option<(f32, f32)>,
}

/// 内嵌视频渲染器（UI/合成线程专用）。
///
/// 故意不实现 `Send`/`Sync`：所有公开方法都校验线程亲和性，
/// 且内部 COM 接口必须在创建它的线程释放。
pub struct MpvRenderer {
    engine: Arc<MpvEngine>,
    render_thread: ThreadId,
    inner: RefCell<Option<RenderInner>>,
    _thread_affinity: PhantomData<*const ()>,
}

impl MpvRenderer {
    /// 在当前（宿主 UI/合成）线程创建渲染器并挂载到引擎。
    ///
    /// 需要引擎处于运行状态且尚未挂载其他渲染器。失败会回滚并释放引擎的渲染占用标记。
    pub fn new(engine: &Arc<MpvEngine>, host: CompositionHost, wake: RenderWake) -> Result<Self> {
        let render_thread = std::thread::current().id();
        if host.width == 0 || host.height == 0 {
            return Err(PlayerError::Render("视频区域尺寸不能为 0".to_owned()));
        }
        let (api, handle) = engine.shared.acquire_render()?;
        let setup = (|| -> Result<RenderInner> {
            let factory: IDXGIFactory2 = unsafe { CreateDXGIFactory1() }
                .map_err(|err| PlayerError::Render(format!("CreateDXGIFactory1 失败：{err}")))?;
            let desc = DXGI_SWAP_CHAIN_DESC1 {
                Width: host.width,
                Height: host.height,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                Stereo: false.into(),
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                BufferUsage: DXGI_USAGE_RENDER_TARGET_OUTPUT,
                BufferCount: 2,
                Scaling: DXGI_SCALING_STRETCH,
                SwapEffect: DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL,
                AlphaMode: DXGI_ALPHA_MODE_PREMULTIPLIED,
                Flags: 0,
            };
            let swapchain: IDXGISwapChain1 = unsafe {
                factory.CreateSwapChainForComposition(&host.device, &desc, None::<&IDXGIOutput>)
            }
            .map_err(|err| {
                PlayerError::Render(format!("CreateSwapChainForComposition 失败：{err}"))
            })?;

            let video_visual: IDCompositionVisual = unsafe { host.dcomp.CreateVisual() }
                .map_err(|err| PlayerError::Render(format!("CreateVisual(视频) 失败：{err}")))?
                .into();
            unsafe { video_visual.SetContent(&swapchain) }.map_err(|err| {
                PlayerError::Render(format!("video_visual.SetContent 失败：{err}"))
            })?;
            // 插在 WebView2 visual 下方：透明 WebView2 的 React 控件位于视频之上。
            unsafe {
                host.root
                    .AddVisual(&video_visual, false, Some(&host.webview_visual))
            }
            .map_err(|err| PlayerError::Render(format!("root.AddVisual(视频) 失败：{err}")))?;
            if let Err(err) = unsafe { host.dcomp.Commit() } {
                remove_video_visual(&host.root, &host.dcomp, &video_visual);
                return Err(PlayerError::Render(format!(
                    "DirectComposition Commit 失败：{err}"
                )));
            }

            let mut init = MpvD3d11InitParams {
                device: host.device.as_raw(),
            };
            let mut params = [
                MpvRenderParam {
                    kind: MPV_RENDER_PARAM_API_TYPE,
                    data: c"d3d11".as_ptr() as *mut c_void,
                },
                MpvRenderParam {
                    kind: MPV_RENDER_PARAM_D3D11_INIT_PARAMS,
                    data: &mut init as *mut MpvD3d11InitParams as *mut c_void,
                },
                MpvRenderParam {
                    kind: MPV_RENDER_PARAM_INVALID,
                    data: ptr::null_mut(),
                },
            ];
            let rctx = match api.render_context_create(handle, &mut params) {
                Ok(rctx) => rctx,
                Err(err) => {
                    remove_video_visual(&host.root, &host.dcomp, &video_visual);
                    return Err(err.into_player_error("mpv_render_context_create"));
                }
            };
            let update_ctx = Box::into_raw(Box::new(UpdateContext { wake }));
            api.render_context_set_update_callback(
                &rctx,
                on_render_update,
                update_ctx as *mut c_void,
            );
            Ok(RenderInner {
                api,
                rctx,
                update_ctx,
                swapchain,
                video_visual,
                dcomp: host.dcomp,
                root: host.root,
                _device: host.device,
                size: (host.width, host.height),
                stretch: None,
            })
        })();

        match setup {
            Ok(inner) => Ok(Self {
                engine: Arc::clone(engine),
                render_thread,
                inner: RefCell::new(Some(inner)),
                _thread_affinity: PhantomData,
            }),
            Err(err) => {
                engine.shared.release_render();
                Err(err)
            }
        }
    }

    /// 在创建渲染器的线程上消费 mpv 更新通知并渲染/呈现。
    ///
    /// 返回本次调用 Present 的帧数；没有新帧时为 0。
    pub fn render(&self) -> Result<usize> {
        self.render_inner(false)
    }

    /// 强制重绘当前帧一次（无视 mpv 的 UPDATE_FRAME 通知）。
    ///
    /// 暂停 / 播放结束后窗口尺寸变化时，mpv 不会产生新帧；必须显式把当前帧
    /// 重新渲染到 ResizeBuffers 后的 backbuffer，否则 DirectComposition 仍显示旧尺寸画面。
    pub fn redraw(&self) -> Result<usize> {
        self.render_inner(true)
    }

    fn render_inner(&self, force_first: bool) -> Result<usize> {
        self.ensure_thread()?;
        let borrow = self.inner.borrow();
        let Some(inner) = borrow.as_ref() else {
            return Ok(0);
        };
        let mut forced = force_first;
        let mut presented = 0usize;
        loop {
            let flags = inner.api.render_context_update(&inner.rctx);
            if flags & MPV_RENDER_UPDATE_FRAME == 0 && !forced {
                break;
            }
            forced = false;
            let backbuffer = unsafe { inner.swapchain.GetBuffer::<ID3D11Texture2D>(0) }
                .map_err(|err| PlayerError::Render(format!("SwapChain.GetBuffer 失败：{err}")))?;
            let mut fbo = MpvD3d11Fbo {
                tex: backbuffer.as_raw(),
            };
            // 关键：不能在 UI 线程阻塞到目标显示时间（否则每帧阻塞 ~33ms）。
            let mut block_for_target_time: c_int = 0;
            let mut params = [
                MpvRenderParam {
                    kind: MPV_RENDER_PARAM_D3D11_FBO,
                    data: &mut fbo as *mut MpvD3d11Fbo as *mut c_void,
                },
                MpvRenderParam {
                    kind: MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME,
                    data: &mut block_for_target_time as *mut c_int as *mut c_void,
                },
                MpvRenderParam {
                    kind: MPV_RENDER_PARAM_INVALID,
                    data: ptr::null_mut(),
                },
            ];
            let render_result = inner.api.render_context_render(&inner.rctx, &mut params);
            // Flip 模型要求 Present 前释放 backbuffer 引用。
            drop(backbuffer);
            render_result.map_err(|err| err.into_player_error("mpv_render_context_render"))?;

            let hr = unsafe { inner.swapchain.Present(0, DXGI_PRESENT(0)) };
            if hr.is_err() {
                return Err(PlayerError::Render(format!(
                    "SwapChain.Present 失败：{hr:?}"
                )));
            }
            presented += 1;
        }
        Ok(presented)
    }

    /// 拖动缩放窗口期间，用 DirectComposition 缩放把当前画面临时铺到新的客户区尺寸。
    ///
    /// 不重建交换链、不重新渲染：拖动过程中每个 `WM_SIZE` 只需提交一次 visual 矩阵，
    /// 画面即时跟随窗口边缘；拖完由 [`Self::resize`] 一次性重建交换链并恢复 1:1。
    pub fn stretch_to(&self, width: u32, height: u32) -> Result<()> {
        self.ensure_thread()?;
        if width == 0 || height == 0 {
            return Ok(());
        }
        let mut borrow = self.inner.borrow_mut();
        let Some(inner) = borrow.as_mut() else {
            return Ok(());
        };
        let stretch = stretch_scale(inner.size, (width, height));
        if inner.stretch == stretch {
            return Ok(());
        }
        apply_stretch(inner, stretch)
    }

    /// 调整 SwapChain 尺寸（窗口尺寸/DPI 变化时在 UI 线程调用）。
    ///
    /// 若之前处于临时拉伸（拖动缩放中），会同时把 visual 恢复为 1:1；
    /// 调用方在尺寸实际变化后需要重绘当前帧。
    pub fn resize(&self, width: u32, height: u32) -> Result<()> {
        self.ensure_thread()?;
        if width == 0 || height == 0 {
            return Ok(());
        }
        let mut borrow = self.inner.borrow_mut();
        let Some(inner) = borrow.as_mut() else {
            return Ok(());
        };
        let size_changed = inner.size != (width, height);
        let had_stretch = inner.stretch.is_some();
        if !size_changed && !had_stretch {
            return Ok(());
        }
        if size_changed {
            unsafe {
                inner.swapchain.ResizeBuffers(
                    0,
                    width,
                    height,
                    DXGI_FORMAT_UNKNOWN,
                    DXGI_SWAP_CHAIN_FLAG(0),
                )
            }
            .map_err(|err| PlayerError::Render(format!("SwapChain.ResizeBuffers 失败：{err}")))?;
            inner.size = (width, height);
        }
        if had_stretch {
            if let Err(err) = set_visual_transform(inner, None) {
                tracing::warn!(error = %err, "恢复视频 visual 变换失败");
            }
        }
        unsafe { inner.dcomp.Commit() }
            .map_err(|err| PlayerError::Render(format!("DirectComposition Commit 失败：{err}")))?;
        if had_stretch {
            inner.stretch = None;
        }
        Ok(())
    }

    /// 释放渲染上下文并从 DirectComposition 树移除视频 visual（幂等）。
    ///
    /// 必须在创建渲染器的线程调用；成功后引擎才允许 `shutdown`。
    pub fn detach(&self) -> Result<()> {
        self.ensure_thread()?;
        let inner = self.inner.borrow_mut().take();
        let Some(inner) = inner else {
            return Ok(());
        };

        // 先让 mpv 停止播放，再释放 render context：播放中直接释放 libmpv 的 VO 会让
        // 它把"输出设备丢失"当成播放错误。停止命令在控制线程同步执行，随后才销毁渲染上下文。
        if let Ok(state) = self.engine.get_state() {
            if matches!(
                state.status,
                super::engine::MpvStatus::Opening
                    | super::engine::MpvStatus::Playing
                    | super::engine::MpvStatus::Paused
            ) {
                if let Err(err) = self.engine.stop() {
                    tracing::debug!(error = %err, "detach 前停止播放失败");
                }
            }
        }

        let RenderInner {
            api,
            rctx,
            update_ctx,
            swapchain,
            video_visual,
            dcomp,
            root,
            _device,
            size: _,
            stretch: _,
        } = inner;

        // 顺序：先停 mpv 渲染上下文，再移出 visual / 释放 D3D 资源；回调上下文最后释放。
        api.render_context_free(rctx);
        let remove = unsafe { root.RemoveVisual(&video_visual) };
        if let Err(err) = remove {
            tracing::warn!(error = %err, "移除视频 visual 失败");
        }
        if let Err(err) = unsafe { dcomp.Commit() } {
            tracing::warn!(error = %err, "DirectComposition Commit 失败");
        }
        // SAFETY: mpv_render_context 已释放，回调不会再被调用。
        unsafe {
            drop(Box::from_raw(update_ctx));
        }
        drop(swapchain);
        drop(video_visual);
        drop(root);
        drop(dcomp);
        drop(_device);
        self.engine.shared.release_render();
        Ok(())
    }

    /// 是否仍挂载在引擎上。
    pub fn is_attached(&self) -> bool {
        self.inner.borrow().is_some()
    }

    fn ensure_thread(&self) -> Result<()> {
        if std::thread::current().id() != self.render_thread {
            return Err(PlayerError::Render(
                "MpvRenderer 只能在创建它的 UI/合成线程调用".to_owned(),
            ));
        }
        Ok(())
    }
}

impl Drop for MpvRenderer {
    fn drop(&mut self) {
        if !self.is_attached() {
            return;
        }
        if let Err(err) = self.detach() {
            tracing::warn!(error = %err, "MpvRenderer 析构时释放渲染资源失败");
        }
    }
}

/// 计算把 `src` 尺寸的交换链画面铺满 `dst` 客户区的缩放比例；尺寸相同则无需拉伸。
fn stretch_scale(src: (u32, u32), dst: (u32, u32)) -> Option<(f32, f32)> {
    if src == dst || src.0 == 0 || src.1 == 0 {
        return None;
    }
    Some((dst.0 as f32 / src.0 as f32, dst.1 as f32 / src.1 as f32))
}

fn transform_matrix(stretch: Option<(f32, f32)>) -> Matrix3x2 {
    let (sx, sy) = stretch.unwrap_or((1.0, 1.0));
    Matrix3x2 {
        M11: sx,
        M12: 0.0,
        M21: 0.0,
        M22: sy,
        M31: 0.0,
        M32: 0.0,
    }
}

fn set_visual_transform(inner: &RenderInner, stretch: Option<(f32, f32)>) -> Result<()> {
    let matrix = transform_matrix(stretch);
    unsafe { inner.video_visual.SetTransform2(&matrix) }
        .map_err(|err| PlayerError::Render(format!("设置视频 visual 变换失败：{err}")))
}

fn apply_stretch(inner: &mut RenderInner, stretch: Option<(f32, f32)>) -> Result<()> {
    set_visual_transform(inner, stretch)?;
    unsafe { inner.dcomp.Commit() }
        .map_err(|err| PlayerError::Render(format!("DirectComposition Commit 失败：{err}")))?;
    inner.stretch = stretch;
    Ok(())
}

fn remove_video_visual(
    root: &IDCompositionVisual,
    dcomp: &IDCompositionDesktopDevice,
    visual: &IDCompositionVisual,
) {
    let _ = unsafe { root.RemoveVisual(visual) };
    let _ = unsafe { dcomp.Commit() };
}

#[cfg(test)]
mod tests {
    use super::stretch_scale;

    #[test]
    fn stretch_scale_only_when_size_differs() {
        assert_eq!(stretch_scale((1280, 720), (1280, 720)), None);
        assert_eq!(stretch_scale((1280, 720), (1920, 1080)), Some((1.5, 1.5)));
        assert_eq!(stretch_scale((0, 720), (1920, 1080)), None);
    }
}
