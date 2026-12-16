//! 内嵌视频渲染宿主（Windows + WebView2 Composition Hosting + libmpv D3D11 Render API）。
//!
//! 职责很小但顺序严格：
//! - 在 Tauri setup（UI 线程）里确认内嵌 `MpvEngine` 已初始化；
//! - 通过 patched wry 暴露的 `CompositionTreeView` 取得窗口的 D3D11 Device / DirectComposition 树；
//! - 在同一 UI 线程创建 `MpvRenderer`（`CreateSwapChainForComposition` + `mpv_render_context_create(d3d11)`），
//!   把视频 visual 插在 WebView2 visual 下方，React 透明浮层因此始终覆盖在视频之上；
//! - 给主窗口装一个独立 subclass：mpv 更新回调只投递 `WM_APP_RENDER`，subclass 在 UI 线程消费通知并调用
//!   `MpvRenderer::render()`；`WM_SIZE` / `WM_DPICHANGED` 时按客户区物理像素 `ResizeBuffers`；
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
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
use windows::Win32::UI::WindowsAndMessaging::{
    GetClientRect, KillTimer, PostMessageW, SetTimer, WM_APP, WM_DPICHANGED, WM_EXITSIZEMOVE,
    WM_SIZE, WM_TIMER,
};

/// 自定义唤醒消息（避免与 wry 的 WM_USER+0x64..0x68 / 其它窗口逻辑冲突）。
const WM_APP_RENDER: u32 = WM_APP + 0x4c;
/// 我们的窗口 subclass id（只用于主窗口渲染宿主）。
const RENDER_SUBCLASS_ID: usize = 0x0E4A;
/// `SIZE_MINIMIZED`（最小化时客户区为 0，不要拿它去 ResizeBuffers）。
const SIZE_MINIMIZED_VALUE: usize = 1;
/// 拖动缩放窗口时合并 ResizeBuffers 的定时器（约 20Hz，而不是每个 WM_SIZE 都重建交换链）。
const RESIZE_TIMER_ID: usize = 0x0E4B;
const RESIZE_COALESCE_MS: u32 = 50;

/// mpv 更新回调可能连续触发多次，合并为一条 `WM_APP_RENDER`。
static RENDER_SCHEDULED: AtomicBool = AtomicBool::new(false);
static FRAMES_PRESENTED: AtomicU64 = AtomicU64::new(0);
static RENDER_ERRORS: AtomicU64 = AtomicU64::new(0);

thread_local! {
    /// 待应用的客户区尺寸（拖动缩放期间由定时器合并消费）。
    static PENDING_RESIZE: Cell<Option<(u32, u32)>> = const { Cell::new(None) };
    static RESIZE_TIMER_ACTIVE: Cell<bool> = const { Cell::new(false) };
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

/// 合并窗口拖动期间的 WM_SIZE：只登记最新尺寸并确保一个 50ms 定时器在跑。
fn queue_resize(hwnd: isize, width: u32, height: u32) {
    PENDING_RESIZE.with(|pending| pending.set(Some((width, height))));
    let active = RESIZE_TIMER_ACTIVE.with(Cell::get);
    if active {
        return;
    }
    RESIZE_TIMER_ACTIVE.with(|flag| flag.set(true));
    let timer = unsafe {
        SetTimer(
            Some(native_hwnd(hwnd)),
            RESIZE_TIMER_ID,
            RESIZE_COALESCE_MS,
            None,
        )
    };
    if timer == 0 {
        // 定时器创建失败时退回立即处理，保证画面不会停在旧尺寸。
        RESIZE_TIMER_ACTIVE.with(|flag| flag.set(false));
        apply_pending_resize();
    }
}

fn cancel_resize_timer(hwnd: isize) {
    if RESIZE_TIMER_ACTIVE.with(|flag| flag.replace(false)) {
        let _ = unsafe { KillTimer(Some(native_hwnd(hwnd)), RESIZE_TIMER_ID) };
    }
}

/// 消费最近一次登记的尺寸：调整 SwapChain 并补绘当前帧。
fn apply_pending_resize() {
    let Some((width, height)) = PENDING_RESIZE.with(|pending| pending.replace(None)) else {
        return;
    };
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
    tracing::debug!(width, height, "内嵌视频渲染器 resize 完成");
    // ResizeBuffers 会丢弃旧 backbuffer：已出过画面时强制重绘当前帧
    // （暂停 / 播完时 mpv 不会发新帧，单纯等更新通知画面会停在旧尺寸），
    // 尚未出过画面时仍走普通更新通知路径。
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
    PENDING_RESIZE.with(|pending| pending.set(None));
    RESIZE_TIMER_ACTIVE.with(|flag| flag.set(false));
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
        WM_SIZE | WM_DPICHANGED => {
            if msg == WM_SIZE && wparam.0 == SIZE_MINIMIZED_VALUE {
                // 最小化时客户区为 0：跳过本次 ResizeBuffers，等恢复后再按实际尺寸调整。
                cancel_resize_timer(hwnd.0 as isize);
                PENDING_RESIZE.with(|pending| pending.set(None));
                return unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) };
            }
            if let Some((width, height)) = client_size(hwnd.0 as isize) {
                tracing::debug!(msg, width, height, "内嵌视频渲染宿主收到尺寸变化");
                queue_resize(hwnd.0 as isize, width, height);
            }
        }
        WM_TIMER if wparam.0 == RESIZE_TIMER_ID => {
            cancel_resize_timer(hwnd.0 as isize);
            apply_pending_resize();
            return LRESULT(0);
        }
        // 拖动结束立即应用最终尺寸，避免等待定时器造成最后一帧延迟。
        WM_EXITSIZEMOVE if PENDING_RESIZE.with(|pending| pending.get()).is_some() => {
            cancel_resize_timer(hwnd.0 as isize);
            apply_pending_resize();
        }
        _ => {}
    }
    unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
}
