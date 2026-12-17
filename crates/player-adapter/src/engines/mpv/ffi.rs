//! libmpv 0.42 动态加载与最小 C API 封装（client API 2.6）。
//!
//! 这里集中所有 C ABI 结构、函数签名与 `unsafe` 调用；
//! 业务模块（`engine` / `events` / `properties`）只通过安全包装访问。

use std::ffi::{c_char, c_int, c_ulong, c_void, CStr, CString, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr;
use std::sync::Arc;

use crate::error::{PlayerError, Result};

pub(crate) type MpvHandle = c_void;
pub(crate) type MpvRenderContext = c_void;

/// 不透明句柄指针包装，允许跨线程传递（libmpv 句柄本身线程安全）。
#[derive(Clone, Copy)]
pub(crate) struct RawMpvHandle(*mut MpvHandle);

unsafe impl Send for RawMpvHandle {}
unsafe impl Sync for RawMpvHandle {}

impl RawMpvHandle {
    pub(crate) fn from_usize(raw: usize) -> Self {
        Self(raw as *mut MpvHandle)
    }

    pub(crate) fn as_usize(self) -> usize {
        self.0 as usize
    }

    pub(crate) fn as_raw(self) -> *mut c_void {
        self.0
    }
}

/// 一次 libmpv 调用失败的信息（错误码 + 可读文本）。
#[derive(Debug, Clone)]
pub(crate) struct MpvCallError {
    pub(crate) code: c_int,
    pub(crate) message: String,
}

impl MpvCallError {
    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: MPV_ERROR_INVALID_PARAMETER,
            message: message.into(),
        }
    }

    pub(crate) fn into_player_error(self, op: impl Into<String>) -> PlayerError {
        PlayerError::MpvCall {
            op: op.into(),
            code: self.code,
            message: self.message,
        }
    }
}

// ---- libmpv 常量（与 mpv 0.42 client.h / render_d3d11.h 对齐）----

pub(crate) const MPV_CLIENT_API_REQUIRED: u32 = (2 << 16) | 6;

pub(crate) const MPV_ERROR_INVALID_PARAMETER: c_int = -4;

pub(crate) const MPV_FORMAT_NONE: c_int = 0;
pub(crate) const MPV_FORMAT_STRING: c_int = 1;
pub(crate) const MPV_FORMAT_FLAG: c_int = 3;
pub(crate) const MPV_FORMAT_INT64: c_int = 4;
pub(crate) const MPV_FORMAT_DOUBLE: c_int = 5;
pub(crate) const MPV_FORMAT_NODE: c_int = 6;
pub(crate) const MPV_FORMAT_NODE_ARRAY: c_int = 7;
pub(crate) const MPV_FORMAT_NODE_MAP: c_int = 8;
pub(crate) const MPV_FORMAT_BYTE_ARRAY: c_int = 9;

pub(crate) const MPV_EVENT_NONE: c_int = 0;
pub(crate) const MPV_EVENT_SHUTDOWN: c_int = 1;
pub(crate) const MPV_EVENT_LOG_MESSAGE: c_int = 2;
pub(crate) const MPV_EVENT_START_FILE: c_int = 6;
pub(crate) const MPV_EVENT_END_FILE: c_int = 7;
pub(crate) const MPV_EVENT_FILE_LOADED: c_int = 8;
pub(crate) const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;
pub(crate) const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;
pub(crate) const MPV_EVENT_QUEUE_OVERFLOW: c_int = 24;

pub(crate) const MPV_END_FILE_REASON_EOF: c_int = 0;
pub(crate) const MPV_END_FILE_REASON_STOP: c_int = 2;
pub(crate) const MPV_END_FILE_REASON_QUIT: c_int = 3;
pub(crate) const MPV_END_FILE_REASON_ERROR: c_int = 4;
pub(crate) const MPV_END_FILE_REASON_REDIRECT: c_int = 5;

pub(crate) const MPV_RENDER_PARAM_INVALID: c_int = 0;
pub(crate) const MPV_RENDER_PARAM_API_TYPE: c_int = 1;
pub(crate) const MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME: c_int = 12;
pub(crate) const MPV_RENDER_PARAM_D3D11_INIT_PARAMS: c_int = 21;
pub(crate) const MPV_RENDER_PARAM_D3D11_FBO: c_int = 22;

pub(crate) const MPV_RENDER_UPDATE_FRAME: u64 = 1;

// ---- C ABI 结构 ----

#[repr(C)]
pub(crate) struct MpvRenderParam {
    pub(crate) kind: c_int,
    pub(crate) data: *mut c_void,
}

#[repr(C)]
pub(crate) struct MpvD3d11InitParams {
    pub(crate) device: *mut c_void,
}

#[repr(C)]
pub(crate) struct MpvD3d11Fbo {
    pub(crate) tex: *mut c_void,
}

#[repr(C)]
struct MpvEvent {
    event_id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

#[repr(C)]
struct MpvEventProperty {
    name: *const c_char,
    format: c_int,
    data: *mut c_void,
}

#[repr(C)]
struct MpvEventStartFile {
    playlist_entry_id: i64,
}

#[repr(C)]
struct MpvEventEndFile {
    reason: c_int,
    error: c_int,
    playlist_entry_id: i64,
    playlist_insert_id: i64,
    playlist_insert_num_entries: c_int,
}

#[repr(C)]
struct MpvEventLogMessage {
    prefix: *const c_char,
    level: *const c_char,
    text: *const c_char,
    log_level: c_int,
}

#[repr(C)]
pub(crate) union MpvNodeData {
    pub(crate) string: *mut c_char,
    pub(crate) flag: c_int,
    pub(crate) int64: i64,
    pub(crate) double_: f64,
    pub(crate) list: *mut MpvNodeList,
    pub(crate) ba: *mut MpvByteArray,
}

#[repr(C)]
pub(crate) struct MpvNode {
    pub(crate) u: MpvNodeData,
    pub(crate) format: c_int,
}

#[repr(C)]
pub(crate) struct MpvNodeList {
    pub(crate) num: c_int,
    pub(crate) values: *mut MpvNode,
    pub(crate) keys: *mut *mut c_char,
}

#[repr(C)]
pub(crate) struct MpvByteArray {
    pub(crate) data: *mut c_void,
    pub(crate) size: usize,
}

/// 已领取的事件视图：字段已从 mpv 内存复制出来，`data` 只在下次 `wait_event` 前有效。
pub(crate) struct RawEvent {
    pub(crate) event_id: c_int,
    pub(crate) error: c_int,
    data: *const c_void,
}

impl RawEvent {
    pub(crate) fn property(&self) -> Option<RawProperty> {
        if self.data.is_null() {
            return None;
        }
        // SAFETY: 事件类型为 PROPERTY_CHANGE 时 data 指向 mpv_event_property，且在下一次 wait_event 前有效。
        unsafe {
            let prop = &*(self.data as *const MpvEventProperty);
            let name = if prop.name.is_null() {
                String::new()
            } else {
                CStr::from_ptr(prop.name).to_string_lossy().into_owned()
            };
            Some(RawProperty {
                name,
                format: prop.format,
                data: prop.data,
            })
        }
    }

    pub(crate) fn start_file(&self) -> Option<StartFileEvent> {
        if self.data.is_null() {
            return None;
        }
        // SAFETY: 事件类型为 START_FILE 时 data 指向 mpv_event_start_file。
        let ev = unsafe { &*(self.data as *const MpvEventStartFile) };
        Some(StartFileEvent {
            playlist_entry_id: ev.playlist_entry_id,
        })
    }

    pub(crate) fn end_file(&self) -> Option<EndFileEvent> {
        if self.data.is_null() {
            return None;
        }
        // SAFETY: 事件类型为 END_FILE 时 data 指向 mpv_event_end_file。
        let ev = unsafe { &*(self.data as *const MpvEventEndFile) };
        Some(EndFileEvent {
            reason: ev.reason,
            error: ev.error,
            playlist_entry_id: ev.playlist_entry_id,
        })
    }

    pub(crate) fn log_message(&self) -> Option<LogMessageEvent> {
        if self.data.is_null() {
            return None;
        }
        // SAFETY: 事件类型为 LOG_MESSAGE 时 data 指向 mpv_event_log_message。
        unsafe {
            let ev = &*(self.data as *const MpvEventLogMessage);
            let copy = |p: *const c_char| {
                if p.is_null() {
                    String::new()
                } else {
                    CStr::from_ptr(p).to_string_lossy().into_owned()
                }
            };
            Some(LogMessageEvent {
                prefix: copy(ev.prefix),
                level: copy(ev.level),
                text: copy(ev.text),
            })
        }
    }
}

pub(crate) struct RawProperty {
    pub(crate) name: String,
    pub(crate) format: c_int,
    pub(crate) data: *const c_void,
}

pub(crate) struct StartFileEvent {
    pub(crate) playlist_entry_id: i64,
}

pub(crate) struct EndFileEvent {
    pub(crate) reason: c_int,
    pub(crate) error: c_int,
    pub(crate) playlist_entry_id: i64,
}

pub(crate) struct LogMessageEvent {
    pub(crate) prefix: String,
    pub(crate) level: String,
    pub(crate) text: String,
}

// ---- 动态库加载 ----

#[link(name = "kernel32")]
extern "system" {
    fn LoadLibraryW(name: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
    fn FreeLibrary(module: *mut c_void) -> i32;
}

fn wide(path: &Path) -> Vec<u16> {
    OsStr::new(path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

type FnApiVersion = unsafe extern "C" fn() -> c_ulong;
type FnCreate = unsafe extern "C" fn() -> *mut MpvHandle;
type FnInitialize = unsafe extern "C" fn(*mut MpvHandle) -> c_int;
type FnTerminateDestroy = unsafe extern "C" fn(*mut MpvHandle);
type FnSetOptionString =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, *const c_char) -> c_int;
type FnCommand = unsafe extern "C" fn(*mut MpvHandle, *const *const c_char) -> c_int;
type FnGetProperty =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, c_int, *mut c_void) -> c_int;
type FnSetProperty =
    unsafe extern "C" fn(*mut MpvHandle, *const c_char, c_int, *mut c_void) -> c_int;
type FnObserveProperty = unsafe extern "C" fn(*mut MpvHandle, u64, *const c_char, c_int) -> c_int;
type FnWaitEvent = unsafe extern "C" fn(*mut MpvHandle, f64) -> *mut MpvEvent;
type FnWakeup = unsafe extern "C" fn(*mut MpvHandle);
type FnFree = unsafe extern "C" fn(*mut c_void);
type FnFreeNodeContents = unsafe extern "C" fn(*mut MpvNode);
type FnErrorString = unsafe extern "C" fn(c_int) -> *const c_char;
type FnRequestLogMessages = unsafe extern "C" fn(*mut MpvHandle, *const c_char) -> c_int;
type FnRenderContextCreate =
    unsafe extern "C" fn(*mut *mut MpvRenderContext, *mut MpvHandle, *mut MpvRenderParam) -> c_int;
type FnRenderContextSetUpdateCallback = unsafe extern "C" fn(
    *mut MpvRenderContext,
    Option<unsafe extern "C" fn(*mut c_void)>,
    *mut c_void,
);
type FnRenderContextUpdate = unsafe extern "C" fn(*mut MpvRenderContext) -> u64;
type FnRenderContextRender =
    unsafe extern "C" fn(*mut MpvRenderContext, *mut MpvRenderParam) -> c_int;
type FnRenderContextFree = unsafe extern "C" fn(*mut MpvRenderContext);

/// libmpv 动态库与函数表。`Arc<MpvApi>` 在句柄、线程与渲染器间共享，
/// 最后一个引用释放时才 `FreeLibrary`。
pub(crate) struct MpvApi {
    module: *mut c_void,
    api_version: FnApiVersion,
    create: FnCreate,
    initialize: FnInitialize,
    terminate_destroy: FnTerminateDestroy,
    set_option_string: FnSetOptionString,
    command: FnCommand,
    get_property: FnGetProperty,
    set_property: FnSetProperty,
    observe_property: FnObserveProperty,
    wait_event: FnWaitEvent,
    wakeup: FnWakeup,
    free: FnFree,
    free_node_contents: FnFreeNodeContents,
    error_string: FnErrorString,
    request_log_messages: FnRequestLogMessages,
    render_context_create: FnRenderContextCreate,
    render_context_set_update_callback: FnRenderContextSetUpdateCallback,
    render_context_update: FnRenderContextUpdate,
    render_context_render: FnRenderContextRender,
    render_context_free: FnRenderContextFree,
}

// SAFETY: libmpv 明确声明除 mpv_wait_event（单线程调用）与 render API（隔离在线程约束内）外，
// 客户端 API 线程安全；函数指针本身无状态。
unsafe impl Send for MpvApi {}
unsafe impl Sync for MpvApi {}

unsafe fn sym<T: Copy>(module: *mut c_void, name: &str) -> Option<T> {
    let cname = CString::new(name).ok()?;
    // SAFETY: module 来自成功的 LoadLibraryW。
    let ptr = unsafe { GetProcAddress(module, cname.as_ptr()) };
    if ptr.is_null() {
        None
    } else {
        Some(unsafe { std::mem::transmute_copy::<*mut c_void, T>(&ptr) })
    }
}

fn missing_symbol(name: &str) -> PlayerError {
    PlayerError::MpvUnavailable(format!("libmpv 缺少符号 {name}"))
}

impl MpvApi {
    pub(crate) fn load(path: &Path) -> Result<Arc<MpvApi>> {
        let wide_path = wide(path);
        // SAFETY: wide_path 以 NUL 结尾且在调用期间有效。
        let module = unsafe { LoadLibraryW(wide_path.as_ptr()) };
        if module.is_null() {
            return Err(PlayerError::MpvUnavailable(format!(
                "加载 {} 失败：{}",
                path.display(),
                std::io::Error::last_os_error()
            )));
        }

        let built = (|| -> Result<MpvApi> {
            macro_rules! load {
                ($name:literal, $ty:ty) => {{
                    // SAFETY: module 为有效模块句柄。
                    let ptr: $ty =
                        unsafe { sym(module, $name) }.ok_or_else(|| missing_symbol($name))?;
                    ptr
                }};
            }
            Ok(MpvApi {
                module,
                api_version: load!("mpv_client_api_version", FnApiVersion),
                create: load!("mpv_create", FnCreate),
                initialize: load!("mpv_initialize", FnInitialize),
                terminate_destroy: load!("mpv_terminate_destroy", FnTerminateDestroy),
                set_option_string: load!("mpv_set_option_string", FnSetOptionString),
                command: load!("mpv_command", FnCommand),
                get_property: load!("mpv_get_property", FnGetProperty),
                set_property: load!("mpv_set_property", FnSetProperty),
                observe_property: load!("mpv_observe_property", FnObserveProperty),
                wait_event: load!("mpv_wait_event", FnWaitEvent),
                wakeup: load!("mpv_wakeup", FnWakeup),
                free: load!("mpv_free", FnFree),
                free_node_contents: load!("mpv_free_node_contents", FnFreeNodeContents),
                error_string: load!("mpv_error_string", FnErrorString),
                request_log_messages: load!("mpv_request_log_messages", FnRequestLogMessages),
                render_context_create: load!("mpv_render_context_create", FnRenderContextCreate),
                render_context_set_update_callback: load!(
                    "mpv_render_context_set_update_callback",
                    FnRenderContextSetUpdateCallback
                ),
                render_context_update: load!("mpv_render_context_update", FnRenderContextUpdate),
                render_context_render: load!("mpv_render_context_render", FnRenderContextRender),
                render_context_free: load!("mpv_render_context_free", FnRenderContextFree),
            })
        })();

        let api = match built {
            Ok(api) => api,
            Err(err) => {
                // SAFETY: 尚未构造 MpvApi（或已在其析构中释放之外），这里只释放一次模块句柄。
                unsafe {
                    FreeLibrary(module);
                }
                return Err(err);
            }
        };

        let version = api.client_api_version();
        if version < MPV_CLIENT_API_REQUIRED {
            return Err(PlayerError::MpvUnavailable(format!(
                "libmpv 客户端 API 版本过低：{}.{}（需要 ≥ {}.{}）",
                version >> 16,
                version & 0xffff,
                MPV_CLIENT_API_REQUIRED >> 16,
                MPV_CLIENT_API_REQUIRED & 0xffff
            )));
        }
        Ok(Arc::new(api))
    }

    pub(crate) fn client_api_version(&self) -> u32 {
        // SAFETY: 函数指针与模块在 self 存活期间有效。
        unsafe { (self.api_version)() }
    }

    pub(crate) fn error_text(&self, code: c_int) -> String {
        // SAFETY: error_string 返回静态 C 字符串，不归调用方释放。
        let ptr = unsafe { (self.error_string)(code) };
        if ptr.is_null() {
            format!("错误码 {code}")
        } else {
            unsafe { CStr::from_ptr(ptr) }
                .to_string_lossy()
                .into_owned()
        }
    }

    fn call_error(&self, code: c_int) -> MpvCallError {
        MpvCallError {
            code,
            message: self.error_text(code),
        }
    }

    pub(crate) fn create_handle(&self) -> Result<RawMpvHandle> {
        // SAFETY: mpv_create 无前置条件。
        let handle = unsafe { (self.create)() };
        if handle.is_null() {
            Err(PlayerError::MpvInit(
                "mpv_create 返回空句柄（内存不足或 LC_NUMERIC 未设为 C）".to_owned(),
            ))
        } else {
            Ok(RawMpvHandle(handle))
        }
    }

    pub(crate) fn initialize_handle(
        &self,
        handle: RawMpvHandle,
    ) -> std::result::Result<(), MpvCallError> {
        // SAFETY: handle 由 create_handle 返回且未销毁。
        let rc = unsafe { (self.initialize)(handle.0) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    /// 终止并销毁句柄；调用方必须保证事件线程已退出且不再访问该句柄。
    pub(crate) fn terminate_destroy(&self, handle: RawMpvHandle) {
        // SAFETY: 由生命周期门控保证独占销毁。
        unsafe { (self.terminate_destroy)(handle.0) };
    }

    pub(crate) fn set_option(
        &self,
        handle: RawMpvHandle,
        name: &str,
        value: &str,
    ) -> std::result::Result<(), MpvCallError> {
        let cname = CString::new(name).map_err(|_| MpvCallError::invalid("选项名包含 NUL"))?;
        let cvalue = CString::new(value).map_err(|_| MpvCallError::invalid("选项值包含 NUL"))?;
        // SAFETY: handle 有效，两个 C 字符串在调用期间有效。
        let rc = unsafe { (self.set_option_string)(handle.0, cname.as_ptr(), cvalue.as_ptr()) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    pub(crate) fn command(
        &self,
        handle: RawMpvHandle,
        args: &[&str],
    ) -> std::result::Result<(), MpvCallError> {
        let c_args: Vec<CString> = args
            .iter()
            .map(|s| CString::new(*s).map_err(|_| MpvCallError::invalid("命令参数包含 NUL")))
            .collect::<std::result::Result<_, _>>()?;
        let mut ptrs: Vec<*const c_char> = c_args.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(ptr::null());
        // SAFETY: handle 有效，ptrs 以 NULL 结尾且缓冲在调用期间有效。
        let rc = unsafe { (self.command)(handle.0, ptrs.as_ptr()) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    pub(crate) fn get_property_raw(
        &self,
        handle: RawMpvHandle,
        name: &str,
        format: c_int,
        data: *mut c_void,
    ) -> std::result::Result<(), MpvCallError> {
        let cname = CString::new(name).map_err(|_| MpvCallError::invalid("属性名包含 NUL"))?;
        // SAFETY: handle 有效，data 由属性封装函数按 format 提供。
        let rc = unsafe { (self.get_property)(handle.0, cname.as_ptr(), format, data) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    pub(crate) fn set_property_raw(
        &self,
        handle: RawMpvHandle,
        name: &str,
        format: c_int,
        data: *mut c_void,
    ) -> std::result::Result<(), MpvCallError> {
        let cname = CString::new(name).map_err(|_| MpvCallError::invalid("属性名包含 NUL"))?;
        // SAFETY: handle 有效，data 由属性封装函数按 format 提供且在调用期间有效。
        let rc = unsafe { (self.set_property)(handle.0, cname.as_ptr(), format, data) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    pub(crate) fn observe_property(
        &self,
        handle: RawMpvHandle,
        reply_userdata: u64,
        name: &str,
        format: c_int,
    ) -> std::result::Result<(), MpvCallError> {
        let cname = CString::new(name).map_err(|_| MpvCallError::invalid("属性名包含 NUL"))?;
        // SAFETY: handle 有效，name 在调用期间有效。
        let rc =
            unsafe { (self.observe_property)(handle.0, reply_userdata, cname.as_ptr(), format) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    /// 返回事件副本；`RawEvent` 内部仅保留 data 指针，必须在下次 `wait_event` 前解析完毕。
    pub(crate) fn wait_event(&self, handle: RawMpvHandle, timeout_seconds: f64) -> RawEvent {
        // SAFETY: 仅事件线程调用 mpv_wait_event（libmpv 要求同一句柄单线程等待事件）。
        let event = unsafe { (self.wait_event)(handle.0, timeout_seconds) };
        if event.is_null() {
            return RawEvent {
                event_id: MPV_EVENT_NONE,
                error: 0,
                data: ptr::null(),
            };
        }
        // SAFETY: mpv_wait_event 返回的指针在下一次调用前有效。
        let ev = unsafe { &*event };
        RawEvent {
            event_id: ev.event_id,
            error: ev.error,
            data: ev.data,
        }
    }

    pub(crate) fn wakeup(&self, handle: RawMpvHandle) {
        // SAFETY: handle 有效；mpv_wakeup 允许从其他线程调用。
        unsafe { (self.wakeup)(handle.0) };
    }

    pub(crate) fn free(&self, data: *mut c_void) {
        if !data.is_null() {
            // SAFETY: 只释放 libmpv 分配的字符串。
            unsafe { (self.free)(data) };
        }
    }

    pub(crate) fn free_node_contents(&self, node: &mut MpvNode) {
        // SAFETY: node 来自成功的 mpv_get_property(NODE) 且未重复释放。
        unsafe { (self.free_node_contents)(node) };
    }

    pub(crate) fn request_log_messages(
        &self,
        handle: RawMpvHandle,
        level: &str,
    ) -> std::result::Result<(), MpvCallError> {
        let clevel = CString::new(level).map_err(|_| MpvCallError::invalid("日志级别包含 NUL"))?;
        // SAFETY: handle 有效，clevel 在调用期间有效。
        let rc = unsafe { (self.request_log_messages)(handle.0, clevel.as_ptr()) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    // ---- Render API（必须只在宿主 UI/合成线程调用）----

    pub(crate) fn render_context_create(
        &self,
        handle: RawMpvHandle,
        params: &mut [MpvRenderParam],
    ) -> std::result::Result<MpvRenderContextPtr, MpvCallError> {
        let mut ctx: *mut MpvRenderContext = ptr::null_mut();
        // SAFETY: handle 有效；params 以 MPV_RENDER_PARAM_INVALID 结尾，缓冲在调用期间有效。
        let rc =
            unsafe { (self.render_context_create)(&mut ctx, handle.as_raw(), params.as_mut_ptr()) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else if ctx.is_null() {
            Err(MpvCallError::invalid(
                "mpv_render_context_create 返回空上下文",
            ))
        } else {
            Ok(MpvRenderContextPtr(ctx))
        }
    }

    pub(crate) fn render_context_set_update_callback(
        &self,
        ctx: &MpvRenderContextPtr,
        callback: unsafe extern "C" fn(*mut c_void),
        data: *mut c_void,
    ) {
        // SAFETY: ctx 有效；回调与 data 在 render_context_free 前保持有效。
        unsafe { (self.render_context_set_update_callback)(ctx.0, Some(callback), data) };
    }

    pub(crate) fn render_context_update(&self, ctx: &MpvRenderContextPtr) -> u64 {
        // SAFETY: 只在渲染线程调用，ctx 有效。
        unsafe { (self.render_context_update)(ctx.0) }
    }

    pub(crate) fn render_context_render(
        &self,
        ctx: &MpvRenderContextPtr,
        params: &mut [MpvRenderParam],
    ) -> std::result::Result<(), MpvCallError> {
        // SAFETY: 只在渲染线程调用，params 以 INVALID 结尾，缓冲在调用期间有效。
        let rc = unsafe { (self.render_context_render)(ctx.0, params.as_mut_ptr()) };
        if rc < 0 {
            Err(self.call_error(rc))
        } else {
            Ok(())
        }
    }

    pub(crate) fn render_context_free(&self, ctx: MpvRenderContextPtr) {
        // SAFETY: ctx 由 create 返回且只释放一次；调用线程为创建它的渲染线程。
        unsafe { (self.render_context_free)(ctx.0) };
    }
}

impl Drop for MpvApi {
    fn drop(&mut self) {
        // SAFETY: 所有用户（线程、渲染器）已释放对 Arc<MpvApi> 的引用，不再调用函数。
        unsafe {
            FreeLibrary(self.module);
        }
    }
}

/// 渲染上下文指针；生命周期由 MpvRenderer 独占，不跨线程传递。
pub(crate) struct MpvRenderContextPtr(*mut MpvRenderContext);
