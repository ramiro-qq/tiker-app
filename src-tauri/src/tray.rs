use crate::browser_clipper::focus_main;
use tauri::{
    menu::MenuBuilder,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let menu = MenuBuilder::new(app)
        .text("tray-show", "显示主窗口")
        .separator()
        .text("tray-search", "搜索")
        .text("tray-explore", "探知")
        .text("tray-create", "新建文档")
        .separator()
        .text("tray-settings", "设置")
        .text("tray-exit", "退出 Tiker")
        .build()?;
    let Some(icon) = app.default_window_icon() else {
        return Err(std::io::Error::other("缺少应用图标").into());
    };
    TrayIconBuilder::with_id("tiker")
        .icon(icon.clone())
        .tooltip("Tiker")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                focus_main(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| {
            let Some(action) = event.id().as_ref().strip_prefix("tray-") else {
                return;
            };
            if action == "exit" {
                app.exit(0);
                return;
            }
            focus_main(app);
            if action != "show" {
                let _ = app.emit_to("main", "tray-action", action);
            }
        })
        .build(app)?;
    Ok(())
}

#[tauri::command]
pub fn finish_close(app: AppHandle, minimize: bool) -> Result<(), String> {
    if !minimize {
        app.exit(0);
        return Ok(());
    }
    if app.tray_by_id("tiker").is_none() {
        return Err("系统托盘不可用，请选择退出 Tiker。".into());
    }
    app.get_webview_window("main")
        .ok_or("找不到主窗口")?
        .hide()
        .map_err(|e| e.to_string())
}
