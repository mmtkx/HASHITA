// 发布构建不弹控制台窗口；调试构建保留控制台以便看 tracing 输出。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Arc;

use app_services::{bridge, commands, Services};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};

mod logging;
#[cfg(windows)]
mod render_host;

/// 把主窗口显示出来并置前。托盘左键、托盘菜单都走这里。
fn show_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        tracing::warn!("找不到主窗口，无法从托盘唤回");
        return;
    };
    if let Err(err) = window.show() {
        tracing::warn!(error = %err, "显示主窗口失败");
    }
    if let Err(err) = window.unminimize() {
        tracing::warn!(error = %err, "取消最小化失败");
    }
    if let Err(err) = window.set_focus() {
        tracing::warn!(error = %err, "聚焦主窗口失败");
    }
}

/// 锁定 / 解除主窗口宽高比（「锁定窗口比例」填充方式使用）。
///
/// `ratio = Some(aspect)` 时在 `WM_SIZING` 里约束拖动缩放的比例，并把当前窗口（非全屏）
/// 调整到视频比例；`None` 时恢复自由缩放。
#[tauri::command]
async fn player_set_aspect_lock(app: AppHandle, ratio: Option<f64>) -> Result<(), String> {
    let ratio = ratio.filter(|value| value.is_finite() && (0.2..=5.0).contains(value));
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    #[cfg(windows)]
    {
        window
            .run_on_main_thread(move || render_host::set_aspect_lock(ratio))
            .map_err(|err| format!("设置窗口比例锁定失败：{err}"))?;
    }
    if let Some(ratio) = ratio {
        if window.is_fullscreen().unwrap_or(false) {
            return Ok(());
        }
        if let Ok(size) = window.inner_size() {
            let scale = window.scale_factor().unwrap_or(1.0);
            let min_width = 1024.0 * scale;
            let min_height = 680.0 * scale;
            let mut width = f64::from(size.width.max(1));
            let mut height = width / ratio;
            if height < min_height {
                height = min_height;
                width = height * ratio;
            }
            if width < min_width {
                width = min_width;
                height = width / ratio;
            }
            if let Ok(Some(monitor)) = window.current_monitor() {
                let monitor_size = monitor.size();
                let max_width = f64::from(monitor_size.width) * 0.94;
                let max_height = f64::from(monitor_size.height) * 0.90;
                if width > max_width {
                    width = max_width;
                    height = width / ratio;
                }
                if height > max_height {
                    height = max_height;
                    width = height * ratio;
                }
            }
            let next_width = width.round().max(1.0) as u32;
            let next_height = height.round().max(1.0) as u32;
            if (next_width, next_height) != (size.width, size.height) {
                window
                    .set_size(tauri::PhysicalSize::new(next_width, next_height))
                    .map_err(|err| format!("调整窗口到视频比例失败：{err}"))?;
            }
        }
    }
    Ok(())
}

/// 首次隐藏到托盘时的系统通知。失败不影响主流程。
fn notify_tray_hint(app: &AppHandle) {
    use tauri_plugin_notification::NotificationExt;
    let result = app
        .notification()
        .builder()
        .title("HASHITA 仍在后台运行")
        .body("窗口已隐藏到托盘。左键托盘图标可唤回，右键可退出。")
        .show();
    if let Err(err) = result {
        // 系统关掉了通知权限、或通知服务不可用时走到这里，属正常情况。
        tracing::info!(error = %err, "托盘提示通知未能送达");
    }
}

/// 托盘图标与菜单：左键唤回窗口，菜单提供「显示」与「退出」。
///
/// 没有托盘就没有「留驻」的意义——窗口一隐藏，用户就再也找不到应用了，
/// 所以托盘与关闭行为总是一起存在，只在关闭那一刻按设置决定是隐藏还是退出。
fn setup_tray(app: &tauri::App) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("HASHITA · 本地动画 / 游戏库")
        // 左键直接唤回窗口更符合直觉，右键才出菜单。
        .show_menu_on_left_click(false)
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "quit" => {
                tracing::info!("从托盘退出应用");
                // 退出前把进度落一次库，别让最后一集的位置停在上一秒。
                if let Some(services) = app.try_state::<Arc<Services>>() {
                    services.flush_before_exit();
                }
                app.exit(0);
            }
            other => tracing::warn!(id = other, "未知的托盘菜单项"),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    // 托盘沿用软件自己的图标，保证任务栏与托盘一眼能对应上。
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    } else {
        tracing::warn!("应用没有默认图标，托盘将显示为空白");
    }
    builder.build(app)?;
    Ok(())
}

/// 当前可执行文件所在目录；解析失败时退回工作目录（只影响便携目录的探测）。
fn exe_dir() -> std::path::PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(std::path::Path::to_path_buf))
        .unwrap_or_else(|| std::path::PathBuf::from("."))
}

fn main() {
    // WebView2 Composition Hosting：必须在创建主窗口/WebView2 之前启用 patched wry 的 composition 路径。
    // 透明窗口 + WebView2 RootVisualTarget + 视频 visual 同窗合成，见 render_host.rs。
    #[cfg(windows)]
    std::env::set_var("WRY_COMPOSITION", "1");

    // 日志在拿到 Tauri 路径之前就要可用，所以先按 exe 位置解析目录：
    // release 优先 `<exe>\data`（便携，整目录可搬走），不可写时回退用户目录。
    let dirs = app_services::app_dirs::AppDirs::resolve(&exe_dir());
    let file_logging = logging::init(&dirs.logs());
    tracing::info!(
        version = env!("CARGO_PKG_VERSION"),
        data_root = %dirs.data_root().display(),
        cache_root = %dirs.cache_root().display(),
        log_dir = %dirs.logs().display(),
        file_logging,
        "应用启动"
    );

    let app_result = tauri::Builder::default()
        // 单实例插件必须是第一个注册的：第二次启动时它会在已有实例里回调，
        // 然后把新进程关掉。没有它，留驻托盘期间双击 exe 就会开出第二个进程抢同一个库。
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            tracing::info!("检测到应用已在运行，唤回已有窗口");
            show_main_window(app);
        }))
        // 更新器：端点与公钥在 tauri.conf.json 的 plugins.updater 里，
        // 私钥只在打包时通过 TAURI_SIGNING_PRIVATE_KEY 提供，绝不进仓库。
        .plugin(tauri_plugin_updater::Builder::new().build())
        // 进程控制：更新安装完成后直接重启到新版本。
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        // 系统选择对话框：设置页的根目录选择走它，才能拿到真实路径。
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            std::fs::create_dir_all(dirs.data_root())?;
            std::fs::create_dir_all(dirs.cache_root())?;

            let services = Services::new_with_cache_root(&dirs.db(), dirs.cache_root())
                .map_err(|err| std::io::Error::other(format!("初始化服务失败：{err}")))?;
            // 启动时顺手清掉磁盘上已删除的资源目录（掉盘的情况会保留配置）。
            match services.prune_resource_roots() {
                Ok(removed) if !removed.is_empty() => {
                    tracing::info!(count = removed.len(), "启动时移除了不存在的资源目录")
                }
                Ok(_) => {}
                Err(err) => tracing::warn!(error = %err, "启动清理资源目录失败"),
            }
            tracing::info!(db = %dirs.db().display(), "数据库就绪");

            bridge::spawn_event_bridge(handle, services.bus().clone());
            let services = Arc::new(services);
            // 游戏进程树与播放会话的常驻轮询任务。
            services.spawn_background_tasks();
            let close_services = Arc::clone(&services);
            app.manage(Arc::clone(&services));

            // 关闭主窗口：留驻模式下只隐藏窗口并阻止关闭，后台轮询继续跑；
            // 关掉留驻则什么也不做，交给默认行为——最后一个窗口关闭即退出进程。
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| std::io::Error::other("找不到主窗口"))?;

            // 内嵌播放器：在 UI 线程预先初始化 libmpv 并把渲染器挂到主窗口的 Composition 树上。
            // DLL 缺失/初始化失败只告警不阻止启动：外部播放器模式仍可正常使用。
            #[cfg(windows)]
            match services.ensure_embedded_engine() {
                Ok(engine) => match window.hwnd() {
                    Ok(hwnd) => {
                        if let Err(err) = render_host::attach(&engine, hwnd.0 as isize) {
                            tracing::warn!(error = %err, "挂载内嵌视频渲染器失败");
                        }
                    }
                    Err(err) => tracing::warn!(error = %err, "读取主窗口句柄失败，跳过渲染器挂载"),
                },
                Err(err) => tracing::warn!(
                    error = %err,
                    "初始化内嵌 libmpv 引擎失败，内嵌模式将不可用（外部播放器不受影响）"
                ),
            }

            let closing_window = window.clone();
            let close_handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if close_services.close_to_tray() {
                        api.prevent_close();
                        if let Err(err) = closing_window.hide() {
                            tracing::warn!(error = %err, "隐藏主窗口失败");
                        }
                        tracing::info!("主窗口已隐藏，应用留驻托盘");
                        // 第一次隐藏时给一条系统通知：否则用户会以为程序已经关了（或卡死），
                        // 之后再想找回来只能靠托盘图标。只提示一次。
                        if !close_services.tray_hint_shown() {
                            notify_tray_hint(&close_handle);
                            close_services.mark_tray_hint_shown();
                        }
                    }
                }
            });

            setup_tray(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_settings,
            commands::save_settings,
            commands::scan_library,
            commands::list_items,
            commands::get_item,
            commands::bind_bangumi_subject,
            commands::list_subdirs,
            commands::list_exe_files,
            commands::game_status,
            commands::set_game_binding,
            commands::start_game,
            commands::running_games,
            commands::active_sessions,
            commands::play_episode,
            commands::play_next_episode,
            commands::player_open,
            commands::player_play,
            commands::player_pause,
            commands::player_stop,
            commands::player_seek,
            commands::player_set_volume,
            commands::player_set_mute,
            commands::player_set_speed,
            commands::player_get_state,
            commands::player_get_tracks,
            commands::player_select_track,
            commands::player_add_subtitle,
            commands::player_next,
            commands::player_previous,
            commands::player_fullscreen,
            player_set_aspect_lock,
            commands::get_player_settings,
            commands::save_player_settings,
            commands::reset_player_settings,
            commands::player_get_stats,
            commands::player_get_chapters,
            commands::player_preview_frame,
            commands::list_system_fonts,
            commands::item_cover,
            commands::item_covers,
            commands::import_drop,
            commands::import_targets,
            commands::detect_category_dirs,
            commands::import_category_dirs,
            commands::prune_resource_roots,
            commands::list_progress,
            commands::get_file_metadata,
            commands::item_episode_titles,
            commands::item_file_thumbnail,
            commands::get_file_view_config,
            commands::get_item_auto_next,
            commands::probe_item_files,
            commands::save_file_view_config,
            commands::set_item_auto_next,
            commands::set_item_cover_image,
            commands::set_progress,
            commands::list_play_history,
            commands::set_collection,
            commands::list_sync_queue,
            commands::sync_stats,
            commands::push_pending,
            commands::sync_pull,
            commands::list_conflicts,
            commands::resolve_conflicts,
            commands::cache_metadata,
            commands::bangumi_status,
            commands::bangumi_account,
            commands::bangumi_subject_preview,
            commands::open_external,
            commands::check_update,
            commands::install_update,
            commands::set_item_nsfw,
            commands::nsfw_candidates,
            commands::nsfw_items,
            commands::rescan_nsfw,
            commands::app_version,
            commands::save_bangumi_config,
            commands::bangumi_authorize,
            commands::bangumi_logout,
            commands::bangumi_complete_manual,
            commands::auto_match,
            commands::search_bangumi,
            commands::plugin_list,
            commands::plugin_install,
            commands::plugin_set_enabled,
            commands::plugin_uninstall,
            commands::plugin_ui_entry,
            commands::plugin_read_items,
            commands::plugin_emit,
            commands::plugin_ui_unloaded,
            commands::plugin_invoke,
            commands::delete_item,
            commands::clear_items,
            commands::log_location,
            commands::metadata_cache_stats,
            commands::clear_metadata_cache,
            commands::cleanup_orphan_progress,
            commands::open_log_dir,
            commands::open_in_explorer,
            commands::pull_item_now,
            commands::refresh_metadata_batch,
            commands::trash_items,
            commands::discard_sync_entry,
            commands::app_folders,
            commands::open_folder,
            commands::set_hide_nsfw,
            commands::list_categories,
            commands::create_category,
            commands::rename_category,
            commands::move_category,
            commands::move_category_beside,
            commands::delete_category,
            commands::swap_category_order,
            commands::assign_items_to_category,
            commands::unassign_items_from_category,
            commands::set_item_categories,
            commands::list_category_items,
            commands::move_category_item,
            commands::list_category_candidates,
            commands::list_uncategorized_items,
            commands::item_categories,
            commands::set_category_cover,
            commands::set_category_cover_image,
            commands::category_cover_images,
            commands::category_cover_preview,
            commands::ui_ready,
        ])
        .build(tauri::generate_context!());

    match app_result {
        Ok(app) => app.run(|handle, event| {
            // 所有退出路径（托盘退出、直接关窗且未留驻、系统退出）统一落盘进度并释放内嵌播放器。
            if let tauri::RunEvent::Exit = event {
                // 先释放 UI 线程上的渲染器（停止 mpv 输出并移除视频 visual），再收尾播放会话与引擎 shutdown；
                // 顺序反了会让引擎因为 render context 仍挂载而拒绝销毁。
                #[cfg(windows)]
                render_host::detach();
                if let Some(services) = handle.try_state::<Arc<Services>>() {
                    services.flush_before_exit();
                }
            }
        }),
        Err(err) => {
            tracing::error!(error = %err, "应用启动失败");
            eprintln!("应用启动失败：{err}");
        }
    }
}
