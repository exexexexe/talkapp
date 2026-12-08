// TalkApp desktop shell: one window on the system WebView2 (no bundled browser),
// so the app stays small on disk and in RAM. All the app logic lives in web/.
//
// Kept light for old PCs:
// - GPU drawing is off unless the user turns on hardware acceleration: a chat window
//   doesn't need it, and WebView2's GPU process alone costs ~85 MB.
// - While minimised (sitting in a call during a game), WebView2 is asked to hand memory back.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::PathBuf;
use tauri::{AppHandle, Manager, WebviewWindowBuilder, WindowEvent};

// Tauri's own defaults for WebView2; setting our own args replaces them, so repeat them.
const BASE_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("shell.json"))
}

fn hardware_acceleration(app: &AppHandle) -> bool {
    settings_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v["hardwareAcceleration"].as_bool())
        .unwrap_or(false)
}

#[tauri::command]
fn get_hardware_acceleration(app: AppHandle) -> bool {
    hardware_acceleration(&app)
}

// Takes effect on the next start: WebView2 reads its flags once, at launch.
#[tauri::command]
fn set_hardware_acceleration(app: AppHandle, on: bool) -> Result<(), String> {
    let path = settings_path(&app).ok_or("no config dir")?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    std::fs::write(path, serde_json::json!({ "hardwareAcceleration": on }).to_string()).map_err(|e| e.to_string())
}

// The new copy waits for this one to be fully gone: two copies on one WebView2 profile
// with different flags (that's the whole point of the restart) refuse to start.
#[tauri::command]
fn restart_app(app: AppHandle) {
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::process::Command::new(exe).arg("--wait-for").arg(std::process::id().to_string()).spawn();
    }
    app.exit(0);
}

#[cfg(windows)]
fn wait_for_previous_instance() {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
    let args: Vec<String> = std::env::args().collect();
    let Some(pid) = args.iter().position(|a| a == "--wait-for").and_then(|i| args.get(i + 1)?.parse::<u32>().ok()) else { return };
    unsafe {
        if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(handle, 10_000);
            let _ = CloseHandle(handle);
        }
    }
    // its WebView2 helpers close right after it
    std::thread::sleep(std::time::Duration::from_millis(800));
}

fn main() {
    #[cfg(windows)]
    wait_for_previous_instance();
    tauri::Builder::default()
        // Opening TalkApp again brings the running window up; a second copy would also
        // fight the first over the WebView2 profile and crash.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![get_hardware_acceleration, set_hardware_acceleration, restart_app])
        .setup(|app| {
            let handle = app.handle();
            let args = if hardware_acceleration(handle) { BASE_ARGS.to_string() } else { format!("{BASE_ARGS} --disable-gpu") };
            let config = app.config().app.windows[0].clone();
            let window = WebviewWindowBuilder::from_config(handle, &config)?
                .additional_browser_args(&args)
                .build()?;
            #[cfg(windows)]
            {
                allow_microphone(&window);
                let w = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::Resized(_) = event {
                        set_low_memory(&w, w.is_minimized().unwrap_or(false));
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running TalkApp");
}

// WebView2 would ask "allow microphone?" for every server address; voice is the
// point of the app, so grant it (and nothing else) without a prompt.
#[cfg(windows)]
fn allow_microphone(window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2PermissionRequestedEventArgs, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    };
    use webview2_com::PermissionRequestedEventHandler;

    let _ = window.with_webview(|webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let handler = PermissionRequestedEventHandler::create(Box::new(
            |_, args: Option<ICoreWebView2PermissionRequestedEventArgs>| {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    args.PermissionKind(&mut kind)?;
                    if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                    }
                }
                Ok(())
            },
        ));
        let mut token = 0i64;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    });
}

// Low = WebView2 trims its caches and pages memory out; scripts (chat, voice) keep running.
#[cfg(windows)]
fn set_low_memory(window: &tauri::WebviewWindow, low: bool) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
    };
    use windows::core::Interface;

    let _ = window.with_webview(move |webview| unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else { return };
        let Ok(core19) = core.cast::<ICoreWebView2_19>() else { return }; // older runtimes: skip
        let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
        let _ = core19.SetMemoryUsageTargetLevel(level);
    });
}
