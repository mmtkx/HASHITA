// Minimal Windows composition hosting support for the HASHITA B-scheme PoC.
//
// This module is intentionally independent from wry's normal windowed WebView2
// hosting. It is enabled when the WRY_COMPOSITION=1 environment variable is set
// before webview creation, and only supports top-level (non-child) webviews.
//
// It creates a WebView2 CompositionController plus a DirectComposition visual
// tree bound to the parent window, forwards mouse input from the parent window
// to the WebView2 composition controller, and exposes the DirectComposition
// handles to the host application so it can insert video visuals below the
// WebView2 overlay in the same composition tree.

use std::{cell::RefCell, collections::HashMap};

use webview2_com::Microsoft::Web::WebView2::Win32::*;
use windows::{
  core::{Error as WinError, Interface},
  Win32::{
    Foundation::*,
    Graphics::{
      Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_FEATURE_LEVEL},
      Direct3D11::{
        D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
      },
      DirectComposition::{
        DCompositionCreateDevice2, IDCompositionDesktopDevice, IDCompositionTarget,
        IDCompositionVisual,
      },
      Dxgi::{IDXGIAdapter, IDXGIDevice},
      Gdi::ScreenToClient,
    },
    UI::{
      Input::KeyboardAndMouse::{TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT},
      Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
      WindowsAndMessaging::*,
    },
  },
};

use super::util;

pub(crate) const COMPOSITION_SUBCLASS_ID: usize = (WM_USER + 0x67) as usize;
const COMPOSITION_DESTROY_MESSAGE: u32 = WM_USER + 0x68;
// windows crate 0.62 does not expose WM_MOUSELEAVE; value from winuser.h.
const WM_MOUSELEAVE_MSG: u32 = 0x02A3;

/// DirectComposition objects created for a composition-hosted webview.
///
/// All interfaces belong to the thread that created the webview (the UI thread)
/// and must only be used on that thread.
#[derive(Clone)]
pub struct CompositionTreeView {
  /// D3D11 device used to create the DirectComposition device. A host renderer
  /// can create composition swap chains on this device.
  pub device: ID3D11Device,
  /// DirectComposition device.
  pub dcomp: IDCompositionDesktopDevice,
  /// Root visual inserted into the composition target.
  pub root: IDCompositionVisual,
  /// Visual used as the WebView2 `RootVisualTarget`. It is a child of `root`.
  pub webview_visual: IDCompositionVisual,
}

pub(crate) struct CreatedTree {
  pub view: CompositionTreeView,
  pub target: IDCompositionTarget,
}

struct TreeEntry {
  view: CompositionTreeView,
  // Keep the target alive for as long as the tree is registered.
  _target: IDCompositionTarget,
}

thread_local! {
  static TREES: RefCell<HashMap<isize, TreeEntry>> = RefCell::new(HashMap::new());
}

/// Appends a line to the file named by `WRY_COMPOSITION_LOG`, if set (PoC diagnostics).
pub(crate) fn debug_log(msg: &str) {
  use std::io::Write;
  if let Ok(path) = std::env::var("WRY_COMPOSITION_LOG") {
    if let Ok(mut file) = std::fs::OpenOptions::new()
      .create(true)
      .append(true)
      .open(path)
    {
      let _ = writeln!(file, "[wry] {msg}");
    }
  }
}

/// Whether composition hosting is requested for this process.
pub(crate) fn is_enabled() -> bool {
  matches!(
    std::env::var("WRY_COMPOSITION").as_deref(),
    Ok("1") | Ok("true")
  )
}

pub(crate) fn create_tree(parent: HWND) -> Result<CreatedTree, WinError> {
  let mut device_opt: Option<ID3D11Device> = None;
  let mut feature_level = D3D_FEATURE_LEVEL::default();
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
      None,
    )?;
  }
  let device = device_opt.ok_or_else(|| WinError::from(E_POINTER))?;
  let dxgi_device: IDXGIDevice = device.cast()?;
  let dcomp: IDCompositionDesktopDevice = unsafe { DCompositionCreateDevice2(&dxgi_device)? };
  let target: IDCompositionTarget = unsafe { dcomp.CreateTargetForHwnd(parent, true)? };
  let root: IDCompositionVisual = unsafe { dcomp.CreateVisual()? }.into();
  let webview_visual: IDCompositionVisual = unsafe { dcomp.CreateVisual()? }.into();
  unsafe {
    root.AddVisual(&webview_visual, true, None::<&IDCompositionVisual>)?;
    target.SetRoot(&root)?;
    dcomp.Commit()?;
  }

  Ok(CreatedTree {
    view: CompositionTreeView {
      device,
      dcomp,
      root,
      webview_visual,
    },
    target,
  })
}

pub(crate) fn register_tree(parent: HWND, created: CreatedTree) {
  TREES.with(|trees| {
    trees.borrow_mut().insert(
      parent.0 as isize,
      TreeEntry {
        view: created.view,
        _target: created.target,
      },
    );
  });
}

pub(crate) fn unregister_tree(parent: HWND) {
  TREES.with(|trees| {
    let _ = trees.borrow_mut().remove(&(parent.0 as isize));
  });
}

/// Runs `f` with the composition tree registered for `parent_hwnd` (the native
/// window HWND passed to Tauri/tao). Must be called on the UI thread.
///
/// The closure runs while the tree registry is borrowed; it must not re-enter
/// this function or drop the webview.
pub fn with_composition_tree<R>(parent_hwnd: isize, f: impl FnOnce(&CompositionTreeView) -> R) -> Option<R> {
  TREES.with(|trees| trees.borrow().get(&parent_hwnd).map(|entry| f(&entry.view)))
}

pub(crate) struct CompositionInputState {
  comp: ICoreWebView2CompositionController,
  controller: ICoreWebView2Controller,
  mouse_buttons: i32,
}

unsafe fn forward_mouse(
  state: &mut CompositionInputState,
  hwnd: HWND,
  msg: u32,
  wparam: WPARAM,
  lparam: LPARAM,
) {
  let x = (lparam.0 as i32) as i16 as i32;
  let y = ((lparam.0 >> 16) as i32) as i16 as i32;

  let (kind, data, point) = match msg {
    WM_MOUSEMOVE => (COREWEBVIEW2_MOUSE_EVENT_KIND_MOVE, 0u32, POINT { x, y }),
    WM_LBUTTONDOWN => {
      state.mouse_buttons |= COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_LEFT_BUTTON.0;
      let _ = unsafe {
        state
          .controller
          .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
      };
      (
        COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOWN,
        0u32,
        POINT { x, y },
      )
    }
    WM_LBUTTONUP => {
      state.mouse_buttons &= !COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_LEFT_BUTTON.0;
      (
        COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_UP,
        0u32,
        POINT { x, y },
      )
    }
    WM_LBUTTONDBLCLK => (
      COREWEBVIEW2_MOUSE_EVENT_KIND_LEFT_BUTTON_DOUBLE_CLICK,
      0u32,
      POINT { x, y },
    ),
    WM_RBUTTONDOWN => {
      state.mouse_buttons |= COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_RIGHT_BUTTON.0;
      let _ = unsafe {
        state
          .controller
          .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
      };
      (
        COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_DOWN,
        0u32,
        POINT { x, y },
      )
    }
    WM_RBUTTONUP => {
      state.mouse_buttons &= !COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_RIGHT_BUTTON.0;
      (
        COREWEBVIEW2_MOUSE_EVENT_KIND_RIGHT_BUTTON_UP,
        0u32,
        POINT { x, y },
      )
    }
    WM_MBUTTONDOWN => {
      state.mouse_buttons |= COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_MIDDLE_BUTTON.0;
      (
        COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_DOWN,
        0u32,
        POINT { x, y },
      )
    }
    WM_MBUTTONUP => {
      state.mouse_buttons &= !COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_MIDDLE_BUTTON.0;
      (
        COREWEBVIEW2_MOUSE_EVENT_KIND_MIDDLE_BUTTON_UP,
        0u32,
        POINT { x, y },
      )
    }
    WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
      let mut pt = POINT { x, y };
      let _ = unsafe { ScreenToClient(hwnd, &mut pt) };
      let delta = ((wparam.0 >> 16) as u16 as i16) as i32 as u32;
      let kind = if msg == WM_MOUSEWHEEL {
        COREWEBVIEW2_MOUSE_EVENT_KIND_WHEEL
      } else {
        COREWEBVIEW2_MOUSE_EVENT_KIND_HORIZONTAL_WHEEL
      };
      (kind, delta, pt)
    }
    WM_MOUSELEAVE_MSG => (
      COREWEBVIEW2_MOUSE_EVENT_KIND_LEAVE,
      0u32,
      POINT { x: 0, y: 0 },
    ),
    _ => return,
  };

  let mut virtual_keys = if msg == WM_MOUSELEAVE_MSG {
    COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_NONE
  } else {
    COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS(state.mouse_buttons)
  };
  if msg != WM_MOUSEWHEEL && msg != WM_MOUSEHWHEEL && msg != WM_MOUSELEAVE_MSG {
    if wparam.0 & 0x0004 != 0 {
      virtual_keys = COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS(virtual_keys.0 | COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_SHIFT.0);
    }
    if wparam.0 & 0x0008 != 0 {
      virtual_keys = COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS(virtual_keys.0 | COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS_CONTROL.0);
    }
  }

  let _ = unsafe { state.comp.SendMouseInput(kind, virtual_keys, data, point) };
}

unsafe fn track_mouse_leave(hwnd: HWND) {
  let mut tme = TRACKMOUSEEVENT {
    cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
    dwFlags: TME_LEAVE,
    hwndTrack: hwnd,
    dwHoverTime: u32::MAX,
  };
  let _ = unsafe { TrackMouseEvent(&mut tme) };
}

pub(crate) unsafe extern "system" fn composition_subclass_proc(
  hwnd: HWND,
  msg: u32,
  wparam: WPARAM,
  lparam: LPARAM,
  _uidsubclass: usize,
  dwrefdata: usize,
) -> LRESULT {
  unsafe {
    match msg {
      WM_SIZE if wparam.0 != SIZE_MINIMIZED as usize => {
        let state = &mut *(dwrefdata as *mut CompositionInputState);
        let mut rect = RECT::default();
        if GetClientRect(hwnd, &mut rect).is_ok() {
          let _ = state.controller.SetBounds(RECT {
            left: 0,
            top: 0,
            right: rect.right,
            bottom: rect.bottom,
          });
        }
      }
      WM_DPICHANGED => {
        let state = &mut *(dwrefdata as *mut CompositionInputState);
        let dpi = util::hwnd_dpi(hwnd);
        if dpi > 0 {
          if let Ok(controller3) = state.controller.cast::<ICoreWebView2Controller3>() {
            let _ = controller3.SetRasterizationScale(dpi as f64 / 96.0);
          }
        }
      }
      WM_SETFOCUS | WM_ENTERSIZEMOVE => {
        let state = &mut *(dwrefdata as *mut CompositionInputState);
        let _ = state
          .controller
          .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
      }
      WM_MOVE | WM_MOVING => {
        let state = &mut *(dwrefdata as *mut CompositionInputState);
        let _ = state.controller.NotifyParentWindowPositionChanged();
      }
      WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONUP | WM_LBUTTONDBLCLK | WM_RBUTTONDOWN
      | WM_RBUTTONUP | WM_MBUTTONDOWN | WM_MBUTTONUP | WM_MOUSEWHEEL | WM_MOUSEHWHEEL
      | WM_MOUSELEAVE_MSG => {
        let state = &mut *(dwrefdata as *mut CompositionInputState);
        if msg == WM_MOUSEMOVE {
          track_mouse_leave(hwnd);
        }
        forward_mouse(state, hwnd, msg, wparam, lparam);
      }
      COMPOSITION_DESTROY_MESSAGE => {
        let _ = RemoveWindowSubclass(hwnd, Some(composition_subclass_proc), COMPOSITION_SUBCLASS_ID);
        drop(Box::from_raw(dwrefdata as *mut CompositionInputState));
      }
      _ => {}
    }

    DefSubclassProc(hwnd, msg, wparam, lparam)
  }
}

pub(crate) unsafe fn attach_subclass(
  parent: HWND,
  comp: &ICoreWebView2CompositionController,
  controller: &ICoreWebView2Controller,
) {
  let state = Box::new(CompositionInputState {
    comp: comp.clone(),
    controller: controller.clone(),
    mouse_buttons: 0,
  });
  unsafe {
    let _ = SetWindowSubclass(
      parent,
      Some(composition_subclass_proc),
      COMPOSITION_SUBCLASS_ID,
      Box::into_raw(state) as _,
    );
  }
}

pub(crate) unsafe fn detach_subclass(parent: HWND) {
  unsafe {
    let _ = SendMessageW(parent, COMPOSITION_DESTROY_MESSAGE, None, None);
    let _ = RemoveWindowSubclass(parent, Some(composition_subclass_proc), COMPOSITION_SUBCLASS_ID);
  }
}
