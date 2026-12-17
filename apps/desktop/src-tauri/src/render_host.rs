//! 内嵌视频渲染宿主（Windows + WebView2 Composition Hosting + libmpv D3D11 Render API）。
//!
//! 职责很小但顺序严格：
//! - 在 Tauri setup（UI 线程）里确认内嵌 `MpvEngine` 已初始化；
//! - 通过 patched wry 暴露的 `CompositionTreeView` 取得窗口的 D3D11 Device / DirectComposition 树；
//! - 在同一 UI 线程创建 `MpvRenderer`（`CreateSwapChainForComposition` + `mpv_render_context_create(d3d11)`），
//!   把视频 visual 插在 WebView2 visual 下方，React 透明浮层因此始终覆盖在视频之上；
//! - 给主窗口装一个独立 subclass：mpv 更新回调只投递 `WM_APP_RENDER`，subclass 在 UI 线程消费通知并调用
//!   `MpvRenderer::render()`；
//! - 窗口尺寸变化：交互拖动期间（`WM_ENTERSIZEMOVE`..`WM_EXITSIZEMOVE`）不重建交换链，只把当前画面
//!   按新客户区做 DirectComposition 临时拉伸（`stretch_to`），拖动结束再一次性 `ResizeBuffers` + 补绘；
//!   最大化 / 全屏 / DPI 切换等非交互变化直接按新尺寸重建并补绘；
//! - 退出（`RunEvent::Exit`）时必须在 UI 线程先 `detach` 渲染器释放 render context / SwapChain / visual，
//!   再让 `Services::flush_before_exit` 关闭播放器和引擎（`MpvEngine::shutdown` 在渲染器仍挂载时会保留引擎）。
//!
//! 线程模型：这里所有状态都在 UI 线程（thread_local）；`wake` 闭包只做线程安全的 `PostMessageW`。

use std::cell::{Cell, RefCell};
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use player_adapter::{CompositionHost, MpvEngine, MpvRenderer, RenderWake};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, GetWindowRect, PostMessageW, WM_APP, WM_DPICHANGED, WM_ENTERSIZEMOVE,
    WM_EXITSIZEMOVE, WM_SIZE, WM_SIZING,
};

/// 自定义唤醒消息（避免与 wry 的 WM_USER+0x64..0x68 / 其它窗口逻辑冲突）。
const WM_APP_RENDER: u32 = WM_APP + 0x4c;
/// 我们的窗口 subclass id（只用于主窗口渲染宿主）。
const RENDER_SUBCLASS_ID: usize = 0x0E4A;
/// `SIZE_MINIMIZED`（最小化时客户区为 0，不要拿它去 ResizeBuffers）。
const SIZE_MINIMIZED_VALUE: usize = 1;
/// 窗口最小尺寸（与 tauri.conf.json 的 minWidth / minHeight 保持一致，锁定比例时按 DPI 换算）。
const MIN_WINDOW_WIDTH: f64 = 1024.0;
const MIN_WINDOW_HEIGHT: f64 = 680.0;
/// `WM_SIZING` 的拖动边标识（winuser.h）。
const WMSZ_LEFT: usize = 1;
const WMSZ_RIGHT: usize = 2;
const WMSZ_TOP: usize = 3;
const WMSZ_TOPLEFT: usize = 4;
const WMSZ_TOPRIGHT: usize = 5;
const WMSZ_BOTTOM: usize = 6;
const WMSZ_BOTTOMLEFT: usize = 7;
const WMSZ_BOTTOMRIGHT: usize = 8;

/// mpv 更新回调可能连续触发多次，合并为一条 `WM_APP_RENDER`。
static RENDER_SCHEDULED: AtomicBool = AtomicBool::new(false);
static FRAMES_PRESENTED: AtomicU64 = AtomicU64::new(0);
static RENDER_ERRORS: AtomicU64 = AtomicU64::new(0);

thread_local! {
    /// 是否处于交互拖动缩放（`WM_ENTERSIZEMOVE` 之后、`WM_EXITSIZEMOVE` 之前）。
    static INTERACTIVE_RESIZE: Cell<bool> = const { Cell::new(false) };
    /// 拖动缩放期间最近一次客户区尺寸；拖动结束时按它一次性重建交换链。
    static PENDING_RESIZE: Cell<Option<(u32, u32)>> = const { Cell::new(None) };
    /// 窗口宽高比锁定（`fillMode = lock-aspect` 且播放器页打开时生效）；None 表示自由缩放。
    static ASPECT_LOCK: Cell<Option<f64>> = const { Cell::new(None) };
    /// 拖四角时上次采用的驱动轴（Some(true) = 以宽度为准，Some(false) = 以高度为准）。
    /// 用于滞回判定：鼠标斜向拖动时两轴相对变化几乎相等，逐帧比较会来回切换导致窗口角点抽动。
    static CORNER_DRIVER_WIDTH: Cell<Option<bool>> = const { Cell::new(None) };
}

/// 设置/清除窗口宽高比锁定；由 Tauri 命令在 UI 线程调用。
pub fn set_aspect_lock(aspect: Option<f64>) {
    let aspect = aspect.filter(|value| value.is_finite() && (0.2..=5.0).contains(value));
    ASPECT_LOCK.with(|cell| cell.set(aspect));
    if aspect.is_none() {
        CORNER_DRIVER_WIDTH.with(|cell| cell.set(None));
    }
}

struct RenderHost {
    hwnd: isize,
    renderer: MpvRenderer,
}

thread_local! {
    static RENDER_HOST: RefCell<Option<RenderHost>> = const { RefCell::new(None) };
}

fn native_hwnd(hwnd: isize) -> HWND {
    HWND(hwnd as *mut c_void)
}

fn client_size(hwnd: isize) -> Option<(u32, u32)> {
    let mut rect = RECT::default();
    unsafe { GetClientRect(native_hwnd(hwnd), &mut rect) }.ok()?;
    let width = (rect.right - rect.left).max(0) as u32;
    let height = (rect.bottom - rect.top).max(0) as u32;
    (width > 0 && height > 0).then_some((width, height))
}

/// 交互拖动中：用 DirectComposition 缩放把当前画面即时铺到新尺寸，不触碰交换链。
///
/// 已出过画面才需要拉伸；尚未出过画面时只记录目标尺寸，等拖动结束一次性建好交换链。
fn stretch_during_drag(width: u32, height: u32) {
    PENDING_RESIZE.with(|pending| pending.set(Some((width, height))));
    if FRAMES_PRESENTED.load(Ordering::Relaxed) == 0 {
        return;
    }
    let result = RENDER_HOST.with(|cell| {
        let borrow = cell.borrow();
        let Some(host) = borrow.as_ref() else {
            return Ok(());
        };
        host.renderer.stretch_to(width, height)
    });
    if let Err(err) = result {
        let failures = RENDER_ERRORS.fetch_add(1, Ordering::Relaxed) + 1;
        if failures <= 3 || failures.is_multiple_of(300) {
            tracing::warn!(error = %err, width, height, "拖动缩放时临时拉伸视频画面失败");
        }
    }
}

/// 按目标客户区尺寸重建交换链，并在已出过画面时强制重绘当前帧。
///
/// `ResizeBuffers` 会丢弃旧 backbuffer：暂停 / 播完时 mpv 不会发新帧，必须显式重绘，
/// 否则 DirectComposition 仍显示旧尺寸画面；尚未出过画面时走普通更新通知路径。
fn apply_resize(width: u32, height: u32) {
    let result = RENDER_HOST.with(|cell| {
        let borrow = cell.borrow();
        let Some(host) = borrow.as_ref() else {
            return Ok(());
        };
        host.renderer.resize(width, height)
    });
    if let Err(err) = result {
        let failures = RENDER_ERRORS.fetch_add(1, Ordering::Relaxed) + 1;
        if failures <= 3 || failures.is_multiple_of(300) {
            tracing::warn!(error = %err, width, height, "内嵌视频渲染器 resize 失败");
        }
        return;
    }
    tracing::trace!(width, height, "内嵌视频渲染器 resize 完成");
    let has_frame = FRAMES_PRESENTED.load(Ordering::Relaxed) > 0;
    let rendered = RENDER_HOST.with(|cell| {
        let borrow = cell.borrow();
        let Some(host) = borrow.as_ref() else {
            return Ok(0);
        };
        if has_frame {
            host.renderer.redraw()
        } else {
            host.renderer.render()
        }
    });
    match rendered {
        Ok(frames) if frames > 0 => {
            FRAMES_PRESENTED.fetch_add(frames as u64, Ordering::Relaxed);
        }
        Ok(_) => {}
        Err(err) => {
            let failures = RENDER_ERRORS.fetch_add(1, Ordering::Relaxed) + 1;
            if failures <= 3 || failures.is_multiple_of(300) {
                tracing::warn!(error = %err, "resize 后渲染补帧失败");
            }
        }
    }
}

/// 拖动结束：按拖拽期间记录的最后尺寸一次性重建交换链并恢复 1:1 显示。
fn finalize_interactive_resize(hwnd: isize) {
    INTERACTIVE_RESIZE.with(|flag| flag.set(false));
    let pending = PENDING_RESIZE.with(|pending| pending.replace(None));
    let Some((width, height)) = pending else {
        return;
    };
    if width > 0 && height > 0 {
        apply_resize(width, height);
        return;
    }
    if let Some((width, height)) = client_size(hwnd) {
        apply_resize(width, height);
    }
}

fn wake_for(hwnd: isize) -> RenderWake {
    Arc::new(move || {
        if RENDER_SCHEDULED.swap(true, Ordering::AcqRel) {
            return;
        }
        let posted =
            unsafe { PostMessageW(Some(native_hwnd(hwnd)), WM_APP_RENDER, WPARAM(0), LPARAM(0)) };
        if posted.is_err() {
            RENDER_SCHEDULED.store(false, Ordering::Release);
        }
    })
}

/// 在 `WM_SIZING` 中按锁定比例修正拖动中的窗口矩形（窗口无边框，外框即客户区）。
///
/// - 拖左右边以宽度为准算高度，拖上下边以高度为准算宽度；拖四角取相对变化更大的轴；
/// - 垂直/水平方向固定靠左/靠上或拖角的对角锚点（不移动窗口中心，否则窗口位置随拖动漂移会反馈出抖动）；
/// - 同时保证不小于配置的最小窗口尺寸（按 DPI 换算成物理像素）。
fn lock_rect_aspect(hwnd: HWND, rect: &mut RECT, edge: usize, aspect: f64) {
    if !aspect.is_finite() || aspect <= 0.0 {
        return;
    }
    let width = f64::from(rect.right - rect.left);
    let height = f64::from(rect.bottom - rect.top);
    if width <= 0.0 || height <= 0.0 {
        return;
    }
    let driver_width = match edge {
        WMSZ_LEFT | WMSZ_RIGHT => true,
        WMSZ_TOP | WMSZ_BOTTOM => false,
        _ => {
            // 四角拖动：优先沿用上次的驱动轴，只有另一轴的相对变化明显更大（超过 1.25 倍）才切换，
            // 避免对角线附近逐帧来回切换导致角点跳动。
            let mut delta_width = 1.0;
            let mut delta_height = 1.0;
            let mut old = RECT::default();
            if unsafe { GetWindowRect(hwnd, &mut old) }.is_ok() {
                let old_width = f64::from((old.right - old.left).max(1));
                let old_height = f64::from((old.bottom - old.top).max(1));
                delta_width = (width - old_width).abs() / old_width;
                delta_height = (height - old_height).abs() / old_height;
            }
            const SWITCH_MARGIN: f64 = 1.25;
            match CORNER_DRIVER_WIDTH.with(Cell::get) {
                Some(true) => delta_height > delta_width * SWITCH_MARGIN,
                Some(false) => delta_width > delta_height * SWITCH_MARGIN,
                None => delta_width >= delta_height,
            }
        }
    };
    if !matches!(edge, WMSZ_LEFT | WMSZ_RIGHT | WMSZ_TOP | WMSZ_BOTTOM) {
        CORNER_DRIVER_WIDTH.with(|cell| cell.set(Some(driver_width)));
    }
    let (mut new_width, mut new_height) = if driver_width {
        (width, width / aspect)
    } else {
        (height * aspect, height)
    };
    let dpi = f64::from(unsafe { GetDpiForWindow(hwnd) }.max(96)) / 96.0;
    let min_width = MIN_WINDOW_WIDTH * dpi;
    let min_height = MIN_WINDOW_HEIGHT * dpi;
    if new_width < min_width {
        new_width = min_width;
        new_height = new_width / aspect;
    }
    if new_height < min_height {
        new_height = min_height;
        new_width = new_height * aspect;
    }
    let width = new_width.round().max(1.0) as i32;
    let height = new_height.round().max(1.0) as i32;
    match edge {
        WMSZ_LEFT => {
            rect.left = rect.right - width;
            rect.bottom = rect.top + height;
        }
        WMSZ_RIGHT => {
            rect.right = rect.left + width;
            rect.bottom = rect.top + height;
        }
        WMSZ_TOP => {
            rect.right = rect.left + width;
            rect.top = rect.bottom - height;
        }
        WMSZ_BOTTOM => {
            rect.right = rect.left + width;
            rect.bottom = rect.top + height;
        }
        WMSZ_TOPLEFT => {
            rect.left = rect.right - width;
            rect.top = rect.bottom - height;
        }
        WMSZ_TOPRIGHT => {
            rect.right = rect.left + width;
            rect.top = rect.bottom - height;
        }
        WMSZ_BOTTOMLEFT => {
            rect.left = rect.right - width;
            rect.bottom = rect.top + height;
        }
        WMSZ_BOTTOMRIGHT => {
            rect.right = rect.left + width;
            rect.bottom = rect.top + height;
        }
        _ => {}
    }
}

/// 在 UI 线程把 libmpv 渲染器挂到主窗口（幂等）。必须在 window 已创建、composition tree 已注册后调用。
pub fn attach(engine: &Arc<MpvEngine>, hwnd: isize) -> Result<(), String> {
    if RENDER_HOST.with(|cell| cell.borrow().is_some()) {
        return Ok(());
    }
    let (width, height) = client_size(hwnd).ok_or_else(|| "无法读取主窗口客户区尺寸".to_owned())?;
    let wake = wake_for(hwnd);
    let renderer = wry::composition::with_composition_tree(hwnd, |tree| {
        let host = CompositionHost {
            device: tree.device.clone(),
            dcomp: tree.dcomp.clone(),
            root: tree.root.clone(),
            webview_visual: tree.webview_visual.clone(),
            width,
            height,
        };
        MpvRenderer::new(engine, host, wake)
    })
    .ok_or_else(|| "未找到主窗口的 WebView2 Composition 树（WRY_COMPOSITION 未生效？）".to_owned())?
    .map_err(|err| err.to_string())?;

    let installed = unsafe {
        SetWindowSubclass(
            native_hwnd(hwnd),
            Some(render_subclass_proc),
            RENDER_SUBCLASS_ID,
            0,
        )
    };
    RENDER_HOST.with(|cell| {
        *cell.borrow_mut() = Some(RenderHost { hwnd, renderer });
    });
    tracing::info!(
        hwnd = format_args!("0x{hwnd:x}"),
        width,
        height,
        installed = ?installed,
        "内嵌视频渲染器已挂载（DirectComposition SwapChain，视频层在 WebView2 下方）"
    );
    Ok(())
}

/// 在 UI 线程释放渲染器（退出前必须先调用，再让引擎 shutdown）。
pub fn detach() {
    let host = RENDER_HOST.with(|cell| cell.borrow_mut().take());
    if let Some(host) = host {
        if let Err(err) = host.renderer.detach() {
            tracing::warn!(error = %err, "释放内嵌视频渲染器失败");
        }
        unsafe {
            let _ = RemoveWindowSubclass(
                native_hwnd(host.hwnd),
                Some(render_subclass_proc),
                RENDER_SUBCLASS_ID,
            );
        }
        tracing::info!(
            frames = FRAMES_PRESENTED.load(Ordering::Relaxed),
            errors = RENDER_ERRORS.load(Ordering::Relaxed),
            "内嵌视频渲染器已释放"
        );
    }
    RENDER_SCHEDULED.store(false, Ordering::Release);
    INTERACTIVE_RESIZE.with(|flag| flag.set(false));
    PENDING_RESIZE.with(|pending| pending.set(None));
    ASPECT_LOCK.with(|aspect| aspect.set(None));
    CORNER_DRIVER_WIDTH.with(|cell| cell.set(None));
}

unsafe extern "system" fn render_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _uid_subclass: usize,
    _dwrefdata: usize,
) -> LRESULT {
    match msg {
        WM_APP_RENDER => {
            // 先清 scheduled 再渲染：渲染期间 mpv 再次回调可以重新投递下一条消息。
            RENDER_SCHEDULED.store(false, Ordering::Release);
            let result = RENDER_HOST.with(|cell| {
                let borrow = cell.borrow();
                let Some(host) = borrow.as_ref() else {
                    return Ok(0);
                };
                host.renderer.render()
            });
            match result {
                Ok(frames) => {
                    if frames > 0 {
                        let previous = FRAMES_PRESENTED.fetch_add(frames as u64, Ordering::Relaxed);
                        if previous == 0 {
                            tracing::info!(
                                frames,
                                "内嵌视频渲染首帧已提交到 DirectComposition SwapChain"
                            );
                        }
                    }
                }
                Err(err) => {
                    let failures = RENDER_ERRORS.fetch_add(1, Ordering::Relaxed) + 1;
                    if failures <= 3 || failures.is_multiple_of(300) {
                        tracing::warn!(error = %err, failures, "内嵌视频渲染帧失败");
                    }
                }
            }
            return LRESULT(0);
        }
        WM_ENTERSIZEMOVE => {
            INTERACTIVE_RESIZE.with(|flag| flag.set(true));
            PENDING_RESIZE.with(|pending| pending.set(None));
            CORNER_DRIVER_WIDTH.with(|cell| cell.set(None));
        }
        WM_EXITSIZEMOVE => {
            CORNER_DRIVER_WIDTH.with(|cell| cell.set(None));
            finalize_interactive_resize(hwnd.0 as isize);
        }
        WM_SIZING => {
            if lparam.0 != 0 {
                if let Some(aspect) = ASPECT_LOCK.with(Cell::get) {
                    let rect = unsafe { &mut *(lparam.0 as *mut RECT) };
                    lock_rect_aspect(hwnd, rect, wparam.0, aspect);
                    return LRESULT(1);
                }
            }
        }
        WM_SIZE | WM_DPICHANGED => {
            if msg == WM_SIZE && wparam.0 == SIZE_MINIMIZED_VALUE {
                // 最小化时客户区为 0：跳过本次 ResizeBuffers，等恢复后再按实际尺寸调整。
                PENDING_RESIZE.with(|pending| pending.set(None));
                return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
            }
            if let Some((width, height)) = client_size(hwnd.0 as isize) {
                if INTERACTIVE_RESIZE.with(Cell::get) {
                    stretch_during_drag(width, height);
                } else {
                    tracing::trace!(msg, width, height, "内嵌视频渲染宿主收到尺寸变化");
                    apply_resize(width, height);
                }
            }
        }
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}
