use std::path::PathBuf;
#[cfg(desktop)]
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
#[cfg(desktop)]
use serde_json::Value;
#[cfg(desktop)]
use tauri::Emitter;
use tauri::Manager;

#[cfg(desktop)]
static TRAY_AVAILABLE: AtomicBool = AtomicBool::new(false);
#[cfg(desktop)]
static EXPLICIT_QUIT: AtomicBool = AtomicBool::new(false);

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPrefs {
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default)]
    pub legacy_global_media_keys: bool,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            close_to_tray: true,
            legacy_global_media_keys: false,
        }
    }
}

pub struct DesktopPrefsState {
    pub prefs: Mutex<DesktopPrefs>,
}

impl DesktopPrefsState {
    pub fn load(app: &tauri::AppHandle) -> Self {
        let prefs = prefs_path(app)
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str::<DesktopPrefs>(&s).ok())
            .unwrap_or_default();
        Self {
            prefs: Mutex::new(prefs),
        }
    }

    #[cfg(desktop)]
    pub fn should_close_to_tray(&self) -> bool {
        !EXPLICIT_QUIT.load(Ordering::Relaxed)
            && TRAY_AVAILABLE.load(Ordering::Relaxed)
            && self.prefs.lock().map(|p| p.close_to_tray).unwrap_or(true)
    }

    #[cfg(desktop)]
    pub fn is_close_to_tray_enabled(&self) -> bool {
        self.prefs.lock().map(|p| p.close_to_tray).unwrap_or(true)
    }
}

#[cfg(desktop)]
pub fn is_explicit_quit() -> bool {
    EXPLICIT_QUIT.load(Ordering::Relaxed)
}

#[cfg(desktop)]
pub fn request_explicit_quit(app: &tauri::AppHandle) {
    EXPLICIT_QUIT.store(true, Ordering::Relaxed);
    if let Some(audio) = app.try_state::<crate::native_audio::NativeAudioState>() {
        audio.engine.stop();
    }
    app.exit(0);
}

fn prefs_path(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path()
        .app_data_dir()
        .ok()
        .map(|d| d.join("desktop-prefs.json"))
}

fn save_prefs(app: &tauri::AppHandle, prefs: &DesktopPrefs) {
    if let Some(path) = prefs_path(app) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(json) = serde_json::to_string_pretty(prefs) {
            let _ = std::fs::write(path, json);
        }
    }
}

#[cfg(desktop)]
pub fn update_close_to_tray_pref(app: &tauri::AppHandle, enabled: bool) -> DesktopPrefs {
    let updated = if let Some(state) = app.try_state::<DesktopPrefsState>() {
        if let Ok(mut guard) = state.prefs.lock() {
            guard.close_to_tray = enabled;
            guard.clone()
        } else {
            DesktopPrefs {
                close_to_tray: enabled,
                ..Default::default()
            }
        }
    } else {
        DesktopPrefs {
            close_to_tray: enabled,
            ..Default::default()
        }
    };
    save_prefs(app, &updated);
    let _ = app.emit("emify-desktop-prefs-changed", &updated);
    updated
}

#[tauri::command]
pub fn desktop_get_prefs(state: tauri::State<'_, DesktopPrefsState>) -> DesktopPrefs {
    state.prefs.lock().map(|p| p.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn desktop_set_close_to_tray(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopPrefsState>,
    enabled: bool,
) -> DesktopPrefs {
    #[cfg(desktop)]
    {
        let _ = state;
        update_close_to_tray_pref(&app, enabled)
    }
    #[cfg(not(desktop))]
    {
        let updated = if let Ok(mut guard) = state.prefs.lock() {
            guard.close_to_tray = enabled;
            guard.clone()
        } else {
            DesktopPrefs {
                close_to_tray: enabled,
                ..Default::default()
            }
        };
        save_prefs(&app, &updated);
        updated
    }
}

#[cfg(desktop)]
pub fn dispatch_media_command(app: &tauri::AppHandle, action: &str, extra: &Value) {
    if let Some(win) = app.get_webview_window("main") {
        let mut payload = extra.as_object().cloned().unwrap_or_default();
        payload.insert("action".to_string(), Value::String(action.to_string()));
        let _ = win.emit("emify-media-command", Value::Object(payload));
        return;
    }
    if let Some(tray_audio) = app.try_state::<crate::tray_audio::TrayAudioState>() {
        if tray_audio.is_active() {
            tray_audio.handle_media_command(app, action, extra);
        }
    }
}

#[cfg(desktop)]
pub fn show_or_recreate_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }
    if let Some(cfg) = app.config().app.windows.first() {
        if let Ok(builder) = tauri::WebviewWindowBuilder::from_config(app, cfg) {
            if let Ok(win) = builder.build() {
                crate::configure_linux_webview(&win);
                let _ = win.show();
                let _ = win.set_focus();
            }
        }
    }
}

#[cfg(desktop)]
pub fn setup_system_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    // On minimal Linux distros and Flatpak GNOME runtimes without libayatana-appindicator3,
    // `libappindicator-sys` panics on `TrayIconBuilder::build`. Catch the unwind and fall back
    // to a pure-Rust D-Bus StatusNotifierItem (`ksni`) tray on Linux so Flatpak never crashes.
    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        setup_system_tray_inner(app)
    }));
    match res {
        Ok(Ok(())) => {
            TRAY_AVAILABLE.store(true, Ordering::Relaxed);
            Ok(())
        }
        Ok(Err(err)) => {
            eprintln!("[gamify] Tauri tray unavailable ({err}); attempting fallback.");
            try_linux_ksni_fallback(app);
            Ok(())
        }
        Err(_) => {
            eprintln!(
                "[gamify] libayatana-appindicator3 unavailable; falling back to pure-Rust ksni D-Bus tray."
            );
            try_linux_ksni_fallback(app);
            Ok(())
        }
    }
}

#[cfg(all(desktop, target_os = "linux"))]
fn build_ksni_icon_pixmap(app: &tauri::AppHandle) -> Vec<ksni::Icon> {
    let Some(img) = app.default_window_icon() else {
        return Vec::new();
    };
    let width = img.width() as i32;
    let height = img.height() as i32;
    let rgba = img.rgba();
    // StatusNotifierItem IconPixmap expects network-byte-order ARGB32 (A, R, G, B).
    let mut argb = Vec::with_capacity(rgba.len());
    for px in rgba.chunks_exact(4) {
        argb.push(px[3]);
        argb.push(px[0]);
        argb.push(px[1]);
        argb.push(px[2]);
    }
    vec![ksni::Icon {
        width,
        height,
        data: argb,
    }]
}

#[cfg(all(desktop, target_os = "linux"))]
fn try_linux_ksni_fallback(app: &tauri::AppHandle) {
    struct GamifyKsniTray {
        app: tauri::AppHandle,
        pixmap: Vec<ksni::Icon>,
    }

    impl ksni::Tray for GamifyKsniTray {
        fn id(&self) -> String {
            "dev.emify.client".to_string()
        }

        fn title(&self) -> String {
            "Gamify Music".to_string()
        }

        fn icon_name(&self) -> String {
            "dev.emify.client".to_string()
        }

        fn icon_pixmap(&self) -> Vec<ksni::Icon> {
            self.pixmap.clone()
        }

        fn activate(&mut self, _x: i32, _y: i32) {
            toggle_main_window(&self.app);
        }

        fn menu(&self) -> Vec<ksni::MenuItem<Self>> {
            use ksni::menu::*;
            let close_to_tray = self
                .app
                .try_state::<DesktopPrefsState>()
                .map(|s| s.is_close_to_tray_enabled())
                .unwrap_or(true);
            let win_visible = self
                .app
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            vec![
                StandardItem {
                    label: if win_visible {
                        "Hide Gamify".into()
                    } else {
                        "Show Gamify".into()
                    },
                    activate: Box::new(|this: &mut Self| toggle_main_window(&this.app)),
                    ..Default::default()
                }
                .into(),
                MenuItem::Separator,
                StandardItem {
                    label: "Play / Pause".into(),
                    activate: Box::new(|this: &mut Self| {
                        dispatch_media_command(&this.app, "toggle_play", &Value::Null);
                    }),
                    ..Default::default()
                }
                .into(),
                StandardItem {
                    label: "Next Track".into(),
                    activate: Box::new(|this: &mut Self| {
                        dispatch_media_command(&this.app, "next", &Value::Null);
                    }),
                    ..Default::default()
                }
                .into(),
                StandardItem {
                    label: "Previous Track".into(),
                    activate: Box::new(|this: &mut Self| {
                        dispatch_media_command(&this.app, "prev", &Value::Null);
                    }),
                    ..Default::default()
                }
                .into(),
                MenuItem::Separator,
                CheckmarkItem {
                    label: "Close to System Tray".into(),
                    checked: close_to_tray,
                    activate: Box::new(|this: &mut Self| {
                        let cur = this
                            .app
                            .try_state::<DesktopPrefsState>()
                            .map(|s| s.is_close_to_tray_enabled())
                            .unwrap_or(true);
                        update_close_to_tray_pref(&this.app, !cur);
                    }),
                    ..Default::default()
                }
                .into(),
                MenuItem::Separator,
                StandardItem {
                    label: "Quit Gamify".into(),
                    activate: Box::new(|this: &mut Self| {
                        request_explicit_quit(&this.app);
                    }),
                    ..Default::default()
                }
                .into(),
            ]
        }
    }

    let handle = app.clone();
    let pixmap = build_ksni_icon_pixmap(app);
    let in_flatpak = std::env::var_os("FLATPAK_ID").is_some();
    TRAY_AVAILABLE.store(true, Ordering::Relaxed);
    std::thread::spawn(move || {
        let service = ksni::TrayService::new(GamifyKsniTray {
            app: handle,
            pixmap,
        });
        let res = if in_flatpak {
            service.run_without_dbus_name()
        } else {
            service.run()
        };
        if let Err(err) = res {
            TRAY_AVAILABLE.store(false, Ordering::Relaxed);
            eprintln!("[gamify] ksni D-Bus tray exited: {err}");
        }
    });
}

#[cfg(all(desktop, not(target_os = "linux")))]
fn try_linux_ksni_fallback(_app: &tauri::AppHandle) {
    TRAY_AVAILABLE.store(false, Ordering::Relaxed);
}

#[cfg(desktop)]
fn setup_system_tray_inner(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{MenuBuilder, MenuItemBuilder};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show_item = MenuItemBuilder::with_id("tray_show", "Show / Hide Gamify").build(app)?;
    let play_pause = MenuItemBuilder::with_id("tray_toggle", "Play / Pause").build(app)?;
    let next_item = MenuItemBuilder::with_id("tray_next", "Next Track").build(app)?;
    let prev_item = MenuItemBuilder::with_id("tray_prev", "Previous Track").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray_quit", "Quit Gamify").build(app)?;

    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&play_pause)
        .item(&next_item)
        .item(&prev_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id("gamify-tray")
        .tooltip("Gamify Music")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray_show" => toggle_main_window(app),
            "tray_toggle" => dispatch_media_command(app, "toggle_play", &Value::Null),
            "tray_next" => dispatch_media_command(app, "next", &Value::Null),
            "tray_prev" => dispatch_media_command(app, "prev", &Value::Null),
            "tray_quit" => request_explicit_quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _ = builder.build(app)?;
    Ok(())
}

#[cfg(desktop)]
fn toggle_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let visible = win.is_visible().unwrap_or(true);
        if visible {
            let _ = win.hide();
        } else {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
    } else {
        show_or_recreate_main_window(app);
    }
}
