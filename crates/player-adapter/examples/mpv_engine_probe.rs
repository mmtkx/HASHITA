//! 独立验证工具：在 Win32 窗口 + DirectComposition 树里驱动 `MpvEngine` / `MpvRenderer`。
//!
//! 仅用于开发与验收（不属于应用运行时）：
//! - 普通播放/长稳：`mpv_engine_probe --dll <libmpv-2.dll> --media <file> --seconds 10 [--loop]`
//! - 功能自检：`mpv_engine_probe --dll <...> --media <file> --self-test [--subtitle <file>]`
//! - 多次创建/销毁：`mpv_engine_probe --dll <...> --media <file> --cycles 5`
//!
//! 默认音频输出用 `null`（避免自动化环境无声卡）；传 `--ao default` 或 `--ao wasapi` 可测真实音频输出。

#[cfg(not(windows))]
fn main() {
    eprintln!("mpv_engine_probe 仅支持 Windows");
}

#[cfg(windows)]
fn main() {
    if let Err(err) = probe::run() {
        eprintln!("FAILED: {err}");
        std::process::exit(1);
    }
}

#[cfg(windows)]
mod probe {
    use std::cell::RefCell;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};

    use player_adapter::{
        CompositionHost, MpvConfig, MpvEngine, MpvEvent, MpvRenderer, MpvState, MpvStatus,
        PlaybackEndReason, RenderWake, TrackKind,
    };
    use tokio::sync::broadcast;
    use windows::core::Interface;
    use windows::Win32::Foundation::{HMODULE, HWND};
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
    };
    use windows::Win32::Graphics::DirectComposition::{
        DCompositionCreateDevice2, IDCompositionDesktopDevice, IDCompositionTarget,
        IDCompositionVisual,
    };
    use windows::Win32::Graphics::Dxgi::{IDXGIAdapter, IDXGIDevice};

    const WS_OVERLAPPEDWINDOW: u32 = 0x00CF_0000;
    const WS_VISIBLE: u32 = 0x1000_0000;
    const SW_SHOW: i32 = 5;
    const WM_SIZE: u32 = 0x0005;
    const WM_CLOSE: u32 = 0x0010;
    const WM_DESTROY: u32 = 0x0002;
    const WM_DPICHANGED: u32 = 0x02E0;
    const WM_APP_RENDER: u32 = 0x8000 + 0x40;
    const PM_REMOVE: u32 = 0x0001;

    const RENDER_WAIT: Duration = Duration::from_secs(10);

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct Msg {
        hwnd: isize,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt_x: i32,
        pt_y: i32,
    }

    type WndProc = unsafe extern "system" fn(isize, u32, usize, isize) -> isize;

    #[repr(C)]
    struct WndClassW {
        style: u32,
        lpfn_wnd_proc: Option<WndProc>,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: isize,
        h_icon: isize,
        h_cursor: isize,
        hbr_background: isize,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassW(class: *const WndClassW) -> u16;
        fn CreateWindowExW(
            ex_style: u32,
            class_name: *const u16,
            window_name: *const u16,
            style: u32,
            x: i32,
            y: i32,
            width: i32,
            height: i32,
            parent: isize,
            menu: isize,
            instance: isize,
            param: *mut c_void,
        ) -> isize;
        fn ShowWindow(hwnd: isize, cmd: i32) -> i32;
        fn UpdateWindow(hwnd: isize) -> i32;
        fn DestroyWindow(hwnd: isize) -> i32;
        fn DefWindowProcW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn GetClientRect(hwnd: isize, rect: *mut Rect) -> i32;
        fn GetMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
        fn PeekMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
        fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn PostQuitMessage(code: i32);
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(name: *const u16) -> isize;
        fn GetCurrentProcess() -> isize;
        fn GetProcessHandleCount(process: isize, count: *mut u32) -> i32;
    }

    fn process_handle_count() -> u32 {
        let mut count = 0u32;
        let ok = unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut count) };
        if ok == 0 {
            0
        } else {
            count
        }
    }

    thread_local! {
        static RENDERER: RefCell<Option<MpvRenderer>> = const { RefCell::new(None) };
    }

    static RENDER_FRAMES: AtomicU64 = AtomicU64::new(0);
    static RENDER_ERRORS: AtomicU64 = AtomicU64::new(0);

    fn wide(text: &str) -> Vec<u16> {
        OsStr::new(text)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: isize,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        match msg {
            WM_SIZE | WM_DPICHANGED => {
                let mut rect = Rect::default();
                if unsafe { GetClientRect(hwnd, &mut rect) } != 0 {
                    let width = (rect.right - rect.left).max(0) as u32;
                    let height = (rect.bottom - rect.top).max(0) as u32;
                    if width > 0 && height > 0 {
                        RENDERER.with(|cell| {
                            if let Some(renderer) = cell.borrow().as_ref() {
                                if let Err(err) = renderer.resize(width, height) {
                                    eprintln!("  [ui] resize 失败：{err}");
                                }
                                if let Err(err) = renderer.render() {
                                    RENDER_ERRORS.fetch_add(1, Ordering::Relaxed);
                                    eprintln!("  [ui] WM_SIZE 后渲染失败：{err}");
                                }
                            }
                        });
                    }
                }
                unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
            }
            WM_APP_RENDER => {
                RENDERER.with(|cell| {
                    if let Some(renderer) = cell.borrow().as_ref() {
                        match renderer.render() {
                            Ok(frames) => {
                                if frames > 0 {
                                    RENDER_FRAMES.fetch_add(frames as u64, Ordering::Relaxed);
                                }
                            }
                            Err(err) => {
                                RENDER_ERRORS.fetch_add(1, Ordering::Relaxed);
                                eprintln!("  [ui] render 失败：{err}");
                            }
                        }
                    }
                });
                0
            }
            WM_CLOSE => {
                unsafe { DestroyWindow(hwnd) };
                0
            }
            WM_DESTROY => {
                unsafe { PostQuitMessage(0) };
                0
            }
            _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
        }
    }

    fn create_window(width: i32, height: i32, title: &str) -> Result<isize, String> {
        let class_name = wide("HashitaMpvEngineProbeWindow");
        let title_w = wide(title);
        let hinstance = unsafe { GetModuleHandleW(ptr::null()) };
        let class = WndClassW {
            style: 0x0002 | 0x0001,
            lpfn_wnd_proc: Some(wnd_proc),
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: hinstance,
            h_icon: 0,
            h_cursor: 0,
            hbr_background: 0,
            lpsz_menu_name: ptr::null(),
            lpsz_class_name: class_name.as_ptr(),
        };
        if unsafe { RegisterClassW(&class) } == 0 {
            return Err("RegisterClassW 失败".to_owned());
        }
        let hwnd = unsafe {
            CreateWindowExW(
                0,
                class_name.as_ptr(),
                title_w.as_ptr(),
                WS_OVERLAPPEDWINDOW | WS_VISIBLE,
                60,
                60,
                width,
                height,
                0,
                0,
                hinstance,
                ptr::null_mut(),
            )
        };
        if hwnd == 0 {
            return Err("CreateWindowExW 失败".to_owned());
        }
        unsafe {
            ShowWindow(hwnd, SW_SHOW);
            UpdateWindow(hwnd);
        }
        Ok(hwnd)
    }

    fn client_size(hwnd: isize) -> Result<(u32, u32), String> {
        let mut rect = Rect::default();
        if unsafe { GetClientRect(hwnd, &mut rect) } == 0 {
            return Err("GetClientRect 失败".to_owned());
        }
        let width = (rect.right - rect.left).max(1) as u32;
        let height = (rect.bottom - rect.top).max(1) as u32;
        Ok((width, height))
    }

    struct Ui {
        hwnd: isize,
        device: ID3D11Device,
        dcomp: IDCompositionDesktopDevice,
        root: IDCompositionVisual,
        webview_visual: IDCompositionVisual,
        _target: IDCompositionTarget,
        width: u32,
        height: u32,
    }

    impl Ui {
        fn new(hwnd: isize) -> Result<Self, String> {
            let (width, height) = client_size(hwnd)?;
            let mut device_opt: Option<ID3D11Device> = None;
            let mut context_opt: Option<windows::Win32::Graphics::Direct3D11::ID3D11DeviceContext> =
                None;
            let mut feature_level =
                windows::Win32::Graphics::Direct3D::D3D_FEATURE_LEVEL::default();
            unsafe {
                D3D11CreateDevice(
                    None::<&IDXGIAdapter>,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device_opt),
                    Some(&mut feature_level),
                    Some(&mut context_opt),
                )
            }
            .map_err(|err| format!("D3D11CreateDevice 失败：{err}"))?;
            let device = device_opt.ok_or("D3D11CreateDevice 未返回设备")?;
            let _context = context_opt.ok_or("D3D11CreateDevice 未返回上下文")?;

            let dxgi_device: IDXGIDevice = device
                .cast()
                .map_err(|err| format!("D3D11Device.cast<IDXGIDevice> 失败：{err}"))?;
            let dcomp: IDCompositionDesktopDevice =
                unsafe { DCompositionCreateDevice2(&dxgi_device) }
                    .map_err(|err| format!("DCompositionCreateDevice2 失败：{err}"))?;
            let target = unsafe { dcomp.CreateTargetForHwnd(HWND(hwnd as *mut c_void), true) }
                .map_err(|err| format!("CreateTargetForHwnd 失败：{err}"))?;
            let root: IDCompositionVisual = unsafe { dcomp.CreateVisual() }
                .map_err(|err| format!("CreateVisual(root) 失败：{err}"))?
                .into();
            let webview_visual: IDCompositionVisual = unsafe { dcomp.CreateVisual() }
                .map_err(|err| format!("CreateVisual(webview) 失败：{err}"))?
                .into();
            // 占位的 WebView2 层；真实应用由 patched wry 的 composition 树提供对应 visual。
            unsafe { root.AddVisual(&webview_visual, true, None::<&IDCompositionVisual>) }
                .map_err(|err| format!("root.AddVisual 失败：{err}"))?;
            unsafe { target.SetRoot(&root) }.map_err(|err| format!("SetRoot 失败：{err}"))?;
            unsafe { dcomp.Commit() }.map_err(|err| format!("Commit 失败：{err}"))?;

            Ok(Self {
                hwnd,
                device,
                dcomp,
                root,
                webview_visual,
                _target: target,
                width,
                height,
            })
        }

        fn host(&self) -> CompositionHost {
            CompositionHost {
                device: self.device.clone(),
                dcomp: self.dcomp.clone(),
                root: self.root.clone(),
                webview_visual: self.webview_visual.clone(),
                width: self.width,
                height: self.height,
            }
        }

        fn wake(&self) -> RenderWake {
            let hwnd = self.hwnd;
            Arc::new(move || unsafe {
                PostMessageW(hwnd, WM_APP_RENDER, 0, 0);
            })
        }
    }

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(label: &str) -> Result<Self, String> {
            let path = std::env::temp_dir().join(format!(
                "hashita-mpv-probe-{}-{}-{}",
                label,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            ));
            std::fs::create_dir_all(&path)
                .map_err(|err| format!("创建临时目录失败 {}：{err}", path.display()))?;
            Ok(Self { path })
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    struct Args {
        dll: PathBuf,
        media: PathBuf,
        subtitle: Option<PathBuf>,
        ao: Option<String>,
        seconds: f64,
        loop_file: bool,
        self_test: bool,
        cycles: Option<usize>,
        width: i32,
        height: i32,
    }

    fn parse_args() -> Result<Args, String> {
        let mut dll: Option<PathBuf> = None;
        let mut media: Option<PathBuf> = None;
        let mut subtitle: Option<PathBuf> = None;
        let mut ao = Some("null".to_owned());
        let mut seconds = 10.0_f64;
        let mut loop_file = false;
        let mut self_test = false;
        let mut cycles = None;
        let mut width = 960;
        let mut height = 540;

        let mut iter = std::env::args().skip(1);
        while let Some(arg) = iter.next() {
            match arg.as_str() {
                "--dll" => dll = Some(PathBuf::from(next_value(&mut iter, "--dll")?)),
                "--media" => media = Some(PathBuf::from(next_value(&mut iter, "--media")?)),
                "--subtitle" => {
                    subtitle = Some(PathBuf::from(next_value(&mut iter, "--subtitle")?));
                }
                "--ao" => {
                    let value = next_value(&mut iter, "--ao")?;
                    ao = if value == "default" {
                        None
                    } else {
                        Some(value)
                    };
                }
                "--seconds" => {
                    let value = next_value(&mut iter, "--seconds")?;
                    seconds = value
                        .parse::<f64>()
                        .map_err(|_| format!("--seconds 无效：{value}"))?;
                    if !seconds.is_finite() || seconds <= 0.0 {
                        return Err("--seconds 必须大于 0".to_owned());
                    }
                }
                "--loop" => loop_file = true,
                "--self-test" => self_test = true,
                "--cycles" => {
                    let value = next_value(&mut iter, "--cycles")?;
                    let count = value
                        .parse::<usize>()
                        .map_err(|_| format!("--cycles 无效：{value}"))?;
                    if count == 0 {
                        return Err("--cycles 必须大于 0".to_owned());
                    }
                    cycles = Some(count);
                }
                "--width" => {
                    let value = next_value(&mut iter, "--width")?;
                    width = value
                        .parse::<i32>()
                        .map_err(|_| format!("--width 无效：{value}"))?;
                }
                "--height" => {
                    let value = next_value(&mut iter, "--height")?;
                    height = value
                        .parse::<i32>()
                        .map_err(|_| format!("--height 无效：{value}"))?;
                }
                "--help" | "-h" => {
                    return Err(
                        "用法：mpv_engine_probe --dll <libmpv-2.dll> --media <文件> [--subtitle <字幕>] [--ao null|default] [--seconds N] [--loop] [--self-test] [--cycles N] [--width W --height H]"
                            .to_owned(),
                    );
                }
                other => return Err(format!("未知参数：{other}")),
            }
        }

        let dll = dll
            .or_else(|| std::env::var_os("HASHITA_LIBMPV").map(PathBuf::from))
            .ok_or("缺少 --dll <libmpv-2.dll>（或设置 HASHITA_LIBMPV）")?;
        let media = media.ok_or("缺少 --media <文件>")?;
        Ok(Args {
            dll,
            media,
            subtitle,
            ao,
            seconds,
            loop_file,
            self_test,
            cycles,
            width,
            height,
        })
    }

    fn next_value(iter: &mut impl Iterator<Item = String>, flag: &str) -> Result<String, String> {
        iter.next().ok_or_else(|| format!("{flag} 缺少参数值"))
    }

    fn pump_messages(timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            let mut msg = unsafe { std::mem::zeroed::<Msg>() };
            while unsafe { PeekMessageW(&mut msg, 0, 0, 0, PM_REMOVE) } != 0 {
                unsafe {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            thread::sleep(Duration::from_millis(8));
        }
    }

    pub fn run() -> Result<(), String> {
        let args = parse_args()?;
        if !args.dll.is_file() {
            return Err(format!("libmpv 动态库不存在：{}", args.dll.display()));
        }
        if !args.media.is_file() {
            return Err(format!("媒体文件不存在：{}", args.media.display()));
        }
        let title = "HASHITA MPV Engine Probe";
        let hwnd = create_window(args.width, args.height, title)?;
        let ui = Ui::new(hwnd)?;
        println!(
            "窗口 0x{hwnd:x} 客户区 {}x{}，引擎探针启动：媒体 {}",
            ui.width,
            ui.height,
            args.media.display()
        );

        let outcome = if let Some(cycles) = args.cycles {
            run_cycles(&args, &ui, cycles)
        } else {
            run_with_controller(&args, &ui)
        };

        // 无论成功失败都先释放渲染器和引擎，再销毁窗口。
        let renderer = RENDERER.with(|cell| cell.borrow_mut().take());
        if let Some(renderer) = renderer {
            if let Err(err) = renderer.detach() {
                eprintln!("清理渲染器失败：{err}");
            }
        }
        unsafe {
            DestroyWindow(hwnd);
        }
        println!(
            "退出：渲染帧数={} 渲染错误={}",
            RENDER_FRAMES.load(Ordering::Relaxed),
            RENDER_ERRORS.load(Ordering::Relaxed)
        );
        outcome
    }

    fn engine_config(args: &Args) -> MpvConfig {
        MpvConfig {
            dll_path: Some(args.dll.clone()),
            audio_output: args.ao.clone(),
            hwdec: "auto-safe".to_owned(),
            ..MpvConfig::default()
        }
    }

    fn run_with_controller(args: &Args, ui: &Ui) -> Result<(), String> {
        let engine = Arc::new(
            MpvEngine::new(engine_config(args)).map_err(|err| format!("创建引擎失败：{err}"))?,
        );
        let host = ui.host();
        let wake = ui.wake();
        let renderer = MpvRenderer::new(&engine, host, wake)
            .map_err(|err| format!("创建渲染器失败：{err}"))?;
        RENDERER.with(|cell| *cell.borrow_mut() = Some(renderer));

        let rx = engine.subscribe();
        let (result_tx, result_rx) = mpsc::channel::<Result<(), String>>();
        let hwnd = ui.hwnd;
        let args_media = args.media.clone();
        let args_subtitle = args.subtitle.clone();
        let self_test = args.self_test;
        let seconds = args.seconds;
        let loop_file = args.loop_file;
        let controller_engine = Arc::clone(&engine);
        let handle = thread::Builder::new()
            .name("probe-controller".to_owned())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let mut log = EventLog {
                        rx,
                        history: Vec::new(),
                    };
                    if self_test {
                        run_self_test(
                            &controller_engine,
                            &args_media,
                            args_subtitle.as_deref(),
                            &mut log,
                        )
                    } else {
                        run_playback(
                            &controller_engine,
                            &args_media,
                            seconds,
                            loop_file,
                            &mut log,
                        )
                    }
                }))
                .unwrap_or_else(|_| Err("控制器线程 panic".to_owned()));
                let _ = result_tx.send(result);
                unsafe {
                    PostMessageW(hwnd, WM_CLOSE, 0, 0);
                }
            })
            .map_err(|err| format!("创建控制器线程失败：{err}"))?;

        // 主线程跑消息循环；控制器结束后会 PostMessage(WM_CLOSE) 退出循环。
        let mut msg = unsafe { std::mem::zeroed::<Msg>() };
        loop {
            let ret = unsafe { GetMessageW(&mut msg, 0, 0, 0) };
            if ret <= 0 {
                break;
            }
            unsafe {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        let _ = handle.join();

        let renderer = RENDERER.with(|cell| cell.borrow_mut().take());
        if let Some(renderer) = renderer {
            renderer
                .detach()
                .map_err(|err| format!("释放渲染器失败：{err}"))?;
        }
        engine
            .shutdown()
            .map_err(|err| format!("关闭引擎失败：{err}"))?;
        println!("引擎已关闭，渲染线程/句柄已释放");
        result_rx
            .recv_timeout(Duration::from_secs(5))
            .map_err(|_| "控制器未返回结果".to_owned())?
    }

    fn run_cycles(args: &Args, ui: &Ui, cycles: usize) -> Result<(), String> {
        let handles_before = process_handle_count();
        let mut handles_baseline: Option<u32> = None;
        let mut last_frames = 0u64;
        for cycle in 1..=cycles {
            let engine = Arc::new(
                MpvEngine::new(engine_config(args))
                    .map_err(|err| format!("第 {cycle} 轮创建引擎失败：{err}"))?,
            );
            let renderer = MpvRenderer::new(&engine, ui.host(), ui.wake())
                .map_err(|err| format!("第 {cycle} 轮创建渲染器失败：{err}"))?;
            RENDERER.with(|cell| *cell.borrow_mut() = Some(renderer));
            engine
                .open(&args.media, 0.0)
                .map_err(|err| format!("第 {cycle} 轮 open 失败：{err}"))?;
            pump_messages(Duration::from_millis(1400));
            let state = engine
                .get_state()
                .map_err(|err| format!("第 {cycle} 轮读取状态失败：{err}"))?;
            let frames = RENDER_FRAMES.load(Ordering::Relaxed);
            println!(
                "cycle {cycle}/{cycles}: status={:?} pos={:?} frames={frames} tracks={}",
                state.status,
                state.position_seconds,
                state.tracks.len()
            );
            if frames <= last_frames {
                return Err(format!("第 {cycle} 轮没有渲染出新帧"));
            }
            last_frames = frames;

            let renderer = RENDERER.with(|cell| cell.borrow_mut().take());
            if let Some(renderer) = renderer {
                renderer
                    .detach()
                    .map_err(|err| format!("第 {cycle} 轮释放渲染器失败：{err}"))?;
            }
            engine
                .shutdown()
                .map_err(|err| format!("第 {cycle} 轮关闭引擎失败：{err}"))?;
            let after = engine
                .get_state()
                .map_err(|err| format!("第 {cycle} 轮关闭后读取状态失败：{err}"))?;
            if after.status != MpvStatus::Stopped {
                return Err(format!(
                    "第 {cycle} 轮关闭后状态应为 stopped，实际 {:?}",
                    after.status
                ));
            }
            drop(engine);
            let now_handles = process_handle_count();
            println!("  第 {cycle} 轮结束后句柄数={now_handles}");
            if handles_baseline.is_none() {
                // 首次使用 D3D11/DirectComposition/libmpv 会一次性创建约 400 个系统句柄，
                // 以预热后的值作为基线观察后续反复创建/销毁是否持续增长。
                handles_baseline = Some(now_handles);
            }
        }
        thread::sleep(Duration::from_millis(500));
        let handles_after = process_handle_count();
        let baseline = handles_baseline.unwrap_or(handles_before);
        let allowed = cycles as u32 * 4 + 8;
        println!(
            "句柄数：启动 {handles_before}，预热后基线 {baseline}，结束 {handles_after}（{cycles} 轮）"
        );
        if handles_after > baseline.saturating_add(allowed) {
            return Err(format!(
                "句柄疑似泄漏：预热后 {baseline} -> {handles_after}（允许 +{allowed}）"
            ));
        }
        Ok(())
    }

    struct EventLog {
        rx: broadcast::Receiver<MpvEvent>,
        history: Vec<MpvEvent>,
    }

    impl EventLog {
        fn wait_for<F>(&mut self, timeout: Duration, predicate: F) -> Result<MpvEvent, String>
        where
            F: Fn(&MpvEvent) -> bool,
        {
            let deadline = Instant::now() + timeout;
            loop {
                if let Some(index) = self.history.iter().position(&predicate) {
                    return Ok(self.history.remove(index));
                }
                if Instant::now() >= deadline {
                    return Err(format!("等待事件超时，已收到：{:?}", self.history));
                }
                match self.rx.try_recv() {
                    Ok(event) => {
                        println!("  event {event:?}");
                        self.history.push(event);
                    }
                    Err(broadcast::error::TryRecvError::Lagged(skipped)) => {
                        println!("  event lagged，跳过 {skipped} 条");
                    }
                    Err(broadcast::error::TryRecvError::Empty) => {
                        thread::sleep(Duration::from_millis(20));
                    }
                    Err(broadcast::error::TryRecvError::Closed) => {
                        return Err("事件通道已关闭".to_owned());
                    }
                }
            }
        }

        fn pump(&mut self) {
            loop {
                match self.rx.try_recv() {
                    Ok(event) => {
                        println!("  event {event:?}");
                        self.history.push(event);
                    }
                    Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        }
    }

    fn wait_state<F>(
        engine: &MpvEngine,
        timeout: Duration,
        description: &str,
        predicate: F,
    ) -> Result<MpvState, String>
    where
        F: Fn(&MpvState) -> bool,
    {
        let deadline = Instant::now() + timeout;
        loop {
            let state = engine
                .get_state()
                .map_err(|err| format!("读取状态失败：{err}"))?;
            if predicate(&state) {
                return Ok(state);
            }
            if Instant::now() >= deadline {
                return Err(format!("等待状态超时（{description}）：{state:?}"));
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    fn wait_renderer_frames(timeout: Duration) -> Result<u64, String> {
        let deadline = Instant::now() + timeout;
        loop {
            let frames = RENDER_FRAMES.load(Ordering::Relaxed);
            if frames > 0 {
                return Ok(frames);
            }
            if Instant::now() >= deadline {
                return Err("等待首帧渲染超时".to_owned());
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    fn run_playback(
        engine: &Arc<MpvEngine>,
        media: &Path,
        seconds: f64,
        loop_file: bool,
        log: &mut EventLog,
    ) -> Result<(), String> {
        let start = Instant::now();
        let deadline = start + Duration::from_secs_f64(seconds);
        engine
            .open(media, 0.0)
            .map_err(|err| format!("open 失败：{err}"))?;
        log.wait_for(Duration::from_secs(15), |event| {
            matches!(event, MpvEvent::FileLoaded { .. })
        })
        .map_err(|_| {
            // 若加载失败，提前把 Error 返回出来。
            if let Some(MpvEvent::Error { message, .. }) = log
                .history
                .iter()
                .find(|event| matches!(event, MpvEvent::Error { .. }))
            {
                format!("播放失败事件：{message}")
            } else {
                "等待 FileLoaded 超时".to_owned()
            }
        })?;
        let frames = wait_renderer_frames(RENDER_WAIT)?;
        println!("首帧渲染完成：frames={frames}");

        let mut last_log = Instant::now() - Duration::from_secs(2);
        let mut reopens = 0usize;
        loop {
            log.pump();
            if let Some(MpvEvent::Error { message, .. }) = log
                .history
                .iter()
                .find(|event| matches!(event, MpvEvent::Error { .. }))
            {
                return Err(format!("播放错误：{message}"));
            }
            let ended_eof = log.history.iter().any(|event| {
                matches!(
                    event,
                    MpvEvent::PlaybackEnded {
                        reason: PlaybackEndReason::Eof
                    }
                )
            });
            if ended_eof {
                if loop_file && Instant::now() < deadline {
                    log.history.retain(|event| {
                        !matches!(
                            event,
                            MpvEvent::PlaybackEnded {
                                reason: PlaybackEndReason::Eof
                            }
                        )
                    });
                    reopens += 1;
                    println!(
                        "循环重开第 {reopens} 次：t={:.1}s",
                        start.elapsed().as_secs_f64()
                    );
                    engine
                        .open(media, 0.0)
                        .map_err(|err| format!("循环重开失败：{err}"))?;
                } else {
                    break;
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            if last_log.elapsed() >= Duration::from_secs(1) {
                last_log = Instant::now();
                let state = engine
                    .get_state()
                    .map_err(|err| format!("读取状态失败：{err}"))?;
                println!(
                    "t={:.1}s status={:?} pos={:?} duration={:?} paused={} speed={} vol={} muted={} tracks={} hwdec={:?} frames={} errors={}",
                    start.elapsed().as_secs_f64(),
                    state.status,
                    state.position_seconds,
                    state.duration_seconds,
                    state.paused,
                    state.speed,
                    state.volume,
                    state.muted,
                    state.tracks.len(),
                    state.hwdec,
                    RENDER_FRAMES.load(Ordering::Relaxed),
                    RENDER_ERRORS.load(Ordering::Relaxed)
                );
            }
            thread::sleep(Duration::from_millis(15));
        }

        let state = engine
            .get_state()
            .map_err(|err| format!("读取最终状态失败：{err}"))?;
        println!(
            "播放结束：status={:?} pos={:?} duration={:?} cycles={} frames={} errors={}",
            state.status,
            state.position_seconds,
            state.duration_seconds,
            reopens + 1,
            RENDER_FRAMES.load(Ordering::Relaxed),
            RENDER_ERRORS.load(Ordering::Relaxed)
        );
        if RENDER_ERRORS.load(Ordering::Relaxed) != 0 {
            return Err("渲染过程中出现错误".to_owned());
        }
        Ok(())
    }

    fn run_self_test(
        engine: &Arc<MpvEngine>,
        media: &Path,
        subtitle: Option<&Path>,
        log: &mut EventLog,
    ) -> Result<(), String> {
        let temp = TempDir::new("selftest")?;
        let mut passed = 0usize;
        let mut check = |name: &str, ok: bool, detail: String| -> Result<(), String> {
            if ok {
                passed += 1;
                println!("PASS {name}: {detail}");
                Ok(())
            } else {
                Err(format!("FAIL {name}: {detail}"))
            }
        };

        // 1. 缺失动态库返回明确错误。
        let missing_dll = MpvEngine::new(MpvConfig {
            dll_path: Some(temp.path.join("missing-libmpv.dll")),
            audio_output: Some("null".to_owned()),
            hwdec: "auto-safe".to_owned(),
            ..MpvConfig::default()
        })
        .err();
        check(
            "missing_dll",
            missing_dll
                .as_ref()
                .map(|err| err.code() == "player_mpv_unavailable")
                .unwrap_or(false),
            format!("{missing_dll:?}"),
        )?;

        let bad_dll_path = temp.path.join("bad-libmpv.dll");
        std::fs::write(&bad_dll_path, b"not a real dll")
            .map_err(|err| format!("写损坏 DLL 失败：{err}"))?;
        let bad_dll = MpvEngine::new(MpvConfig {
            dll_path: Some(bad_dll_path),
            audio_output: Some("null".to_owned()),
            hwdec: "auto-safe".to_owned(),
            ..MpvConfig::default()
        })
        .err();
        check(
            "bad_dll",
            bad_dll
                .as_ref()
                .map(|err| err.code() == "player_mpv_unavailable")
                .unwrap_or(false),
            format!("{bad_dll:?}"),
        )?;

        // 2. 打开缺失媒体同步报错。
        let missing_media = engine.open(&temp.path.join("missing.mp4"), 0.0).err();
        check(
            "missing_media",
            missing_media
                .as_ref()
                .map(|err| err.code() == "media_not_found")
                .unwrap_or(false),
            format!("{missing_media:?}"),
        )?;

        // 3. 正常打开并播放（渲染帧 > 0）。
        engine
            .open(media, 0.0)
            .map_err(|err| format!("open 失败：{err}"))?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(event, MpvEvent::FileLoaded { .. })
        })?;
        let state = wait_state(engine, RENDER_WAIT, "进入 playing", |state| {
            state.status == MpvStatus::Playing
        })?;
        let frames = wait_renderer_frames(RENDER_WAIT)?;
        check(
            "open_play",
            state.status == MpvStatus::Playing && state.duration_seconds.unwrap_or(0.0) > 0.0,
            format!(
                "status={:?} duration={:?} frames={frames}",
                state.status, state.duration_seconds
            ),
        )?;

        // 4. 轨道列表与当前选中轨道。
        let tracks = engine
            .list_tracks()
            .map_err(|err| format!("list_tracks 失败：{err}"))?;
        let audio_track = tracks
            .iter()
            .find(|track| track.kind == TrackKind::Audio && track.selected)
            .cloned();
        check(
            "tracks",
            !tracks.is_empty() && audio_track.is_some(),
            format!("tracks={tracks:?}"),
        )?;
        let audio_id = audio_track.map(|track| track.id).unwrap_or_default();

        let other_audio = tracks
            .iter()
            .find(|track| track.kind == TrackKind::Audio && !track.selected)
            .map(|track| track.id);
        if let Some(other_audio_id) = other_audio {
            log.history.clear();
            engine
                .select_track(TrackKind::Audio, other_audio_id)
                .map_err(|err| format!("切换音轨失败：{err}"))?;
            log.wait_for(Duration::from_secs(5), |event| {
                matches!(
                    event,
                    MpvEvent::TracksChanged {
                        audio_track_id: Some(id),
                        ..
                    } if *id == other_audio_id
                )
            })?;
            wait_state(engine, Duration::from_secs(5), "切换音轨", |state| {
                state.audio_track_id == Some(other_audio_id)
            })?;
            engine
                .select_track(TrackKind::Audio, audio_id)
                .map_err(|err| format!("切回原音轨失败：{err}"))?;
            log.wait_for(Duration::from_secs(5), |event| {
                matches!(
                    event,
                    MpvEvent::TracksChanged {
                        audio_track_id: Some(id),
                        ..
                    } if *id == audio_id
                )
            })?;
            wait_state(engine, Duration::from_secs(5), "切回原音轨", |state| {
                state.audio_track_id == Some(audio_id)
            })?;
            check(
                "switch_audio",
                true,
                format!("audio {audio_id} -> {other_audio_id} -> {audio_id}"),
            )?;
        } else {
            println!("SKIP switch_audio: 当前媒体只有一条音轨");
        }

        let other_embedded_sub = tracks
            .iter()
            .find(|track| track.kind == TrackKind::Subtitle && !track.external && !track.selected)
            .map(|track| track.id);
        if let Some(other_sub_id) = other_embedded_sub {
            log.history.clear();
            engine
                .select_subtitle_track(Some(other_sub_id))
                .map_err(|err| format!("切换内嵌字幕失败：{err}"))?;
            log.wait_for(Duration::from_secs(5), |event| {
                matches!(
                    event,
                    MpvEvent::TracksChanged {
                        subtitle_track_id: Some(id),
                        ..
                    } if *id == other_sub_id
                )
            })?;
            wait_state(
                engine,
                Duration::from_secs(5),
                "切换内嵌字幕",
                |state| state.subtitle_track_id == Some(other_sub_id),
            )?;
            check(
                "switch_embedded_subtitle",
                true,
                format!("embedded subtitle -> {other_sub_id}"),
            )?;
        } else {
            println!("SKIP switch_embedded_subtitle: 当前媒体没有其它内嵌字幕轨");
        }

        // 5. 暂停/继续。
        engine.pause().map_err(|err| format!("pause 失败：{err}"))?;
        wait_state(engine, RENDER_WAIT, "暂停", |state| {
            state.paused && state.status == MpvStatus::Paused
        })?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(event, MpvEvent::PausedChanged { paused: true })
        })?;
        engine.play().map_err(|err| format!("play 失败：{err}"))?;
        wait_state(engine, RENDER_WAIT, "继续", |state| {
            !state.paused && state.status == MpvStatus::Playing
        })?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(event, MpvEvent::PausedChanged { paused: false })
        })?;
        check(
            "pause_resume",
            true,
            "pause -> paused -> play -> playing".to_owned(),
        )?;

        // 6. seek。
        engine
            .seek(2.0)
            .map_err(|err| format!("seek 失败：{err}"))?;
        let state = wait_state(engine, RENDER_WAIT, "seek 到 2s", |state| {
            state
                .position_seconds
                .map(|pos| (pos - 2.0).abs() < 0.6)
                .unwrap_or(false)
        })?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(event, MpvEvent::TimeChanged { position_seconds, .. } if *position_seconds >= 1.0)
        })?;
        check(
            "seek",
            true,
            format!("position={:?}", state.position_seconds),
        )?;
        let seek_invalid = engine.seek(-1.0).err();
        check(
            "seek_invalid",
            seek_invalid
                .as_ref()
                .map(|err| err.code() == "player_invalid_argument")
                .unwrap_or(false),
            format!("{seek_invalid:?}"),
        )?;

        // 7. 音量/静音/倍速。
        engine
            .set_volume(35.0)
            .map_err(|err| format!("set_volume 失败：{err}"))?;
        let state = wait_state(engine, Duration::from_secs(3), "音量 35", |state| {
            (state.volume - 35.0).abs() < 0.5
        })?;
        let invalid_volume = engine.set_volume(150.0).err();
        check(
            "volume",
            state.volume == 35.0
                && invalid_volume
                    .as_ref()
                    .map(|err| err.code() == "player_invalid_argument")
                    .unwrap_or(false),
            format!("volume={} invalid={invalid_volume:?}", state.volume),
        )?;
        engine
            .set_mute(true)
            .map_err(|err| format!("set_mute 失败：{err}"))?;
        let state = wait_state(engine, Duration::from_secs(3), "静音", |state| {
            state.muted
        })?;
        engine
            .set_mute(false)
            .map_err(|err| format!("取消静音失败：{err}"))?;
        wait_state(engine, Duration::from_secs(3), "取消静音", |state| {
            !state.muted
        })?;
        check("mute", true, format!("muted={}", state.muted))?;
        engine
            .set_speed(1.5)
            .map_err(|err| format!("set_speed 失败：{err}"))?;
        let state = wait_state(engine, Duration::from_secs(3), "倍速 1.5", |state| {
            (state.speed - 1.5).abs() < 0.01
        })?;
        let invalid_speed = engine.set_speed(9.0).err();
        check(
            "speed",
            (state.speed - 1.5).abs() < 0.01
                && invalid_speed
                    .as_ref()
                    .map(|err| err.code() == "player_invalid_argument")
                    .unwrap_or(false),
            format!("speed={} invalid={invalid_speed:?}", state.speed),
        )?;
        engine
            .set_speed(1.0)
            .map_err(|err| format!("恢复倍速失败：{err}"))?;

        // 8. 选择已知音轨 + 未知轨道报错。
        engine
            .select_track(TrackKind::Audio, audio_id)
            .map_err(|err| format!("select_track(audio, {audio_id}) 失败：{err}"))?;
        let unknown = engine.select_track(TrackKind::Audio, 999_999).err();
        check(
            "select_track",
            unknown
                .as_ref()
                .map(|err| err.code() == "player_invalid_argument")
                .unwrap_or(false),
            format!("unknown={unknown:?}"),
        )?;

        // 9. 外挂字幕加载、关闭、再选中。
        let subtitle_path = if let Some(path) = subtitle {
            if !path.is_file() {
                return Err(format!("--subtitle 指向的字幕不存在：{}", path.display()));
            }
            path.to_path_buf()
        } else {
            let path = temp.path.join("probe.zh.srt");
            std::fs::write(
                &path,
                "1\n00:00:00,000 --> 00:00:05,000\nHASHITA probe subtitle\n",
            )
            .map_err(|err| format!("写测试字幕失败：{err}"))?;
            path
        };
        let before_sub_tracks = engine
            .list_tracks()
            .map_err(|err| format!("list_tracks 失败：{err}"))?;
        engine
            .add_subtitle(&subtitle_path)
            .map_err(|err| format!("add_subtitle 失败：{err}"))?;
        let changed = log.wait_for(Duration::from_secs(8), |event| match event {
            MpvEvent::TracksChanged { tracks, .. } => {
                tracks.len() > before_sub_tracks.len()
                    && tracks.iter().any(|track| {
                        track.kind == TrackKind::Subtitle && track.external && track.selected
                    })
            }
            _ => false,
        });
        let tracks_after = engine
            .list_tracks()
            .map_err(|err| format!("list_tracks 失败：{err}"))?;
        let external_sub = tracks_after
            .iter()
            .find(|track| track.kind == TrackKind::Subtitle && track.external)
            .cloned();
        let state_after_add = engine
            .get_state()
            .map_err(|err| format!("读取状态失败：{err}"))?;
        check(
            "add_subtitle",
            changed.is_ok()
                && external_sub
                    .as_ref()
                    .map(|track| {
                        track.selected
                            && state_after_add.subtitle_track_id == Some(track.id)
                            && track
                                .external_filename
                                .as_deref()
                                .map(|name| {
                                    name.to_lowercase().contains("probe") || subtitle.is_some()
                                })
                                .unwrap_or(false)
                    })
                    .unwrap_or(false),
            format!(
                "sub_track={external_sub:?} state_sub_id={:?} event={:?}",
                state_after_add.subtitle_track_id, changed
            ),
        )?;

        log.history.clear();
        engine
            .disable_subtitles()
            .map_err(|err| format!("disable_subtitles 失败：{err}"))?;
        log.wait_for(Duration::from_secs(5), |event| {
            matches!(
                event,
                MpvEvent::TracksChanged {
                    subtitle_track_id: None,
                    tracks,
                    ..
                } if !tracks.iter().any(|track| track.kind == TrackKind::Subtitle && track.selected)
            )
        })?;
        let disabled = wait_state(engine, Duration::from_secs(5), "关闭字幕", |state| {
            state.subtitle_track_id.is_none()
        })?;
        check(
            "disable_subtitles",
            disabled.subtitle_track_id.is_none(),
            format!("subtitle_track_id={:?}", disabled.subtitle_track_id),
        )?;

        let sub_track_id = external_sub
            .as_ref()
            .map(|track| track.id)
            .ok_or("没有可重新选中的外挂字幕轨")?;
        log.history.clear();
        engine
            .select_subtitle_track(Some(sub_track_id))
            .map_err(|err| format!("重新选择字幕失败：{err}"))?;
        log.wait_for(Duration::from_secs(5), |event| {
            matches!(
                event,
                MpvEvent::TracksChanged {
                    subtitle_track_id: Some(id),
                    ..
                } if *id == sub_track_id
            )
        })?;
        let reselected = wait_state(
            engine,
            Duration::from_secs(5),
            "重新选中字幕",
            |state| state.subtitle_track_id == Some(sub_track_id),
        )?;
        check(
            "select_subtitle",
            reselected.subtitle_track_id == Some(sub_track_id),
            format!("subtitle_track_id={:?}", reselected.subtitle_track_id),
        )?;

        // 10. 全屏标记进入状态快照。
        engine
            .set_fullscreen(true)
            .map_err(|err| format!("set_fullscreen 失败：{err}"))?;
        let fs = wait_state(engine, Duration::from_secs(2), "全屏标记", |state| {
            state.fullscreen
        })?;
        engine
            .set_fullscreen(false)
            .map_err(|err| format!("恢复全屏标记失败：{err}"))?;
        check(
            "fullscreen_flag",
            fs.fullscreen,
            "state.fullscreen=true".to_owned(),
        )?;

        // 11. stop -> PlaybackEnded(Stop)，停止后 play 返回 not_playing。
        engine.stop().map_err(|err| format!("stop 失败：{err}"))?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(
                event,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Stop
                }
            )
        })?;
        let stopped = wait_state(engine, RENDER_WAIT, "停止", |state| {
            state.status == MpvStatus::Stopped
        })?;
        let play_after_stop = engine.play().err();
        check(
            "stop",
            stopped.status == MpvStatus::Stopped
                && !stopped.paused
                && play_after_stop
                    .as_ref()
                    .map(|err| err.code() == "player_not_playing")
                    .unwrap_or(false),
            format!(
                "status={:?} play_after_stop={play_after_stop:?}",
                stopped.status
            ),
        )?;

        // 11.1 从指定起点续播（open(start_seconds)）。
        log.history.clear();
        engine
            .open(media, 3.0)
            .map_err(|err| format!("续播 open 失败：{err}"))?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(event, MpvEvent::FileLoaded { .. })
        })?;
        let resumed = wait_state(
            engine,
            Duration::from_millis(1500),
            "续播起点",
            |state| {
                state.status == MpvStatus::Playing
                    && state
                        .position_seconds
                        .map(|pos| pos >= 2.5)
                        .unwrap_or(false)
            },
        )?;
        check(
            "resume_open",
            true,
            format!("open(3.0) -> position={:?}", resumed.position_seconds),
        )?;
        engine
            .stop()
            .map_err(|err| format!("续播后 stop 失败：{err}"))?;
        log.wait_for(RENDER_WAIT, |event| {
            matches!(
                event,
                MpvEvent::PlaybackEnded {
                    reason: PlaybackEndReason::Stop
                }
            )
        })?;

        // 12. 损坏文件通过事件与状态返回错误。
        let corrupt = temp.path.join("corrupt.mp4");
        std::fs::write(&corrupt, b"this is not a valid media file")
            .map_err(|err| format!("写损坏文件失败：{err}"))?;
        log.history.clear();
        engine
            .open(&corrupt, 0.0)
            .map_err(|err| format!("打开损坏文件入口报错（期望异步错误）：{err}"))?;
        let error_event = log.wait_for(Duration::from_secs(15), |event| {
            matches!(event, MpvEvent::Error { .. })
        })?;
        let error_state = wait_state(
            engine,
            Duration::from_secs(5),
            "损坏文件 Error",
            |state| state.status == MpvStatus::Error && state.error.is_some(),
        )?;
        let message = match error_event {
            MpvEvent::Error { message, .. } => message,
            _ => unreachable!(),
        };
        check(
            "corrupt_file",
            error_state.status == MpvStatus::Error && !message.is_empty(),
            format!("message={message} state_error={:?}", error_state.error),
        )?;

        // 13. 加载外挂字幕时文件不存在返回明确错误。
        let missing_sub = engine.add_subtitle(&temp.path.join("missing.ass")).err();
        check(
            "missing_subtitle",
            missing_sub
                .as_ref()
                .map(|err| err.code() == "player_subtitle_not_found")
                .unwrap_or(false),
            format!("{missing_sub:?}"),
        )?;

        // 14. 仍挂着渲染器时 shutdown 必须拒绝，避免破坏 render API 生命周期。
        let early_shutdown = engine.shutdown().err();
        check(
            "shutdown_guard",
            early_shutdown
                .as_ref()
                .map(|err| err.code() == "player_render_in_use")
                .unwrap_or(false),
            format!("{early_shutdown:?}"),
        )?;

        if RENDER_ERRORS.load(Ordering::Relaxed) != 0 {
            return Err("渲染过程中出现错误".to_owned());
        }
        println!("SELF-TEST PASSED：{passed} 项检查全部通过");
        Ok(())
    }
}
