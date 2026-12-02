pub mod fs_android;
pub mod fs_desktop;
pub mod fs_ios;
pub mod grant_registry;
pub mod platform_fs;

use serde::Serialize;
use tauri::{Manager, State, WebviewWindow, WindowEvent};

use grant_registry::ScopedFileRegistry;
use platform_fs::{NativeFsError, NativeFsErrorCode, PlatformFsAdapter};

const DEFAULT_APP_SCOPE: &str = "device-file-reader";
const WINDOW_TITLE_PREFIX: &str = "aiapp-core Tauri Desktop";
const MAX_STATUS_SUMMARY_BYTES: usize = 160;

#[derive(Default)]
pub struct AppState {
    pub registry: ScopedFileRegistry,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SelectFileResponse {
    Selected {
        handle: String,
        #[serde(rename = "displayName")]
        display_name: Option<String>,
        platform: String,
    },
    Cancelled {
        platform: String,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileResponse {
    pub content: String,
    pub utf8_bytes: usize,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseFileResponse {
    pub released: bool,
    pub platform: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCapabilitiesResponse {
    pub platform: String,
    pub supports_device_file_read: bool,
    pub build_mode: &'static str,
    pub has_test_harness_commands: bool,
    pub bridge_wired: bool,
    pub bridge_mode: &'static str,
}

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_scoped_file);

/// Returns a human-readable summary of the native bridge wiring registered at startup.
pub fn native_bridge_registration_summary() -> &'static str {
    let _ = tauri_plugin_scoped_file::plugin_crate_name();
    "scoped-file plugin registered at startup: android=com.aiapp.scopedfile.ScopedFilePlugin, ios=init_plugin_scoped_file, desktop=DesktopFsAdapter"
}

fn active_bridge_mode() -> &'static str {
    #[cfg(target_os = "android")]
    {
        "tauri-android-plugin"
    }
    #[cfg(target_os = "ios")]
    {
        "tauri-ios-plugin"
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        "desktop-native-adapter"
    }
}

fn scoped_file_bridge_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    #[cfg(target_os = "android")]
    {
        tauri::plugin::Builder::new("scoped-file")
            .setup(|_app, api| {
                let handle =
                    api.register_android_plugin("com.aiapp.scopedfile", "ScopedFilePlugin")?;
                fs_android::register_tauri_android_plugin(handle)?;
                Ok(())
            })
            .build()
    }
    #[cfg(target_os = "ios")]
    {
        tauri::plugin::Builder::new("scoped-file")
            .setup(|_app, api| {
                let handle = api.register_ios_plugin(init_plugin_scoped_file)?;
                fs_ios::register_tauri_ios_plugin(handle)?;
                Ok(())
            })
            .build()
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        tauri::plugin::Builder::new("scoped-file")
            .setup(|_app, _api| Ok(()))
            .build()
    }
}

/// Returns the active platform adapter for the current compile target.
pub fn active_adapter() -> Box<dyn PlatformFsAdapter> {
    #[cfg(target_os = "android")]
    {
        Box::new(fs_android::AndroidSafAdapter)
    }
    #[cfg(target_os = "ios")]
    {
        Box::new(fs_ios::IosSecurityScopedAdapter)
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        Box::new(fs_desktop::DesktopFsAdapter)
    }
}

fn validate_status_summary(summary: &str, platform: &str) -> Result<(), NativeFsError> {
    if summary.is_empty() || summary.len() > MAX_STATUS_SUMMARY_BYTES {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            platform,
            format!("status_summary must be 1..={MAX_STATUS_SUMMARY_BYTES} bytes"),
        ));
    }
    if !summary.bytes().all(|b| (0x20..=0x7E).contains(&b)) {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            platform,
            "status_summary must be single-line printable ASCII without control characters",
        ));
    }
    Ok(())
}

/// Prompt the user via the OS native file picker and mint a window- and app-scoped handle.
#[tauri::command]
fn select_scoped_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SelectFileResponse, NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name().to_string();
    match adapter.pick_file()? {
        None => Ok(SelectFileResponse::Cancelled { platform }),
        Some(selection) => {
            let display_name = selection
                .display_name
                .or_else(|| selection.target.display_name());
            let handle = state
                .registry
                .mint(window.label(), DEFAULT_APP_SCOPE, selection.target)?;
            eprintln!("[aiapp-bridge] select_minted handle={handle}");
            Ok(SelectFileResponse::Selected {
                handle,
                display_name,
                platform,
            })
        }
    }
}

/// Read an authorized file strictly via its opaque `aiapp-file-ref://<uuid>` handle.
#[tauri::command]
fn read_scoped_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    file_ref: String,
) -> Result<ReadFileResponse, NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name().to_string();
    let target = state
        .registry
        .resolve(window.label(), DEFAULT_APP_SCOPE, &file_ref)?;
    let raw_bytes = adapter.read_authorized(&target)?;
    let utf8_bytes = raw_bytes.len();
    let content = String::from_utf8(raw_bytes).map_err(|_| {
        NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            platform.clone(),
            "selected file is not valid UTF-8",
        )
    })?;
    Ok(ReadFileResponse {
        content,
        utf8_bytes,
        platform,
    })
}

/// Release a previously minted handle and revoke any underlying platform authorization.
#[tauri::command]
fn release_scoped_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    file_ref: String,
) -> Result<ReleaseFileResponse, NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name().to_string();
    let target = state
        .registry
        .release(window.label(), DEFAULT_APP_SCOPE, &file_ref)?;
    adapter.release_authorized(&target)?;
    eprintln!("[aiapp-bridge] release_ok handle={file_ref}");
    Ok(ReleaseFileResponse {
        released: true,
        platform,
    })
}

/// Report host runtime capabilities for the normal production build.
#[tauri::command]
fn get_host_capabilities() -> HostCapabilitiesResponse {
    let adapter = active_adapter();
    HostCapabilitiesResponse {
        platform: adapter.platform_name().to_string(),
        supports_device_file_read: true,
        build_mode: "normal",
        has_test_harness_commands: false,
        bridge_wired: true,
        bridge_mode: active_bridge_mode(),
    }
}

/// Update the window title with a validated non-sensitive single-line ASCII status summary.
#[tauri::command]
fn update_window_status_title(
    window: WebviewWindow,
    status_summary: String,
) -> Result<(), NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name();
    validate_status_summary(&status_summary, platform)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let title = format!("{WINDOW_TITLE_PREFIX} | {status_summary}");
        window.set_title(&title).map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                platform,
                format!("failed to update window title: {e}"),
            )
        })
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = window;
        eprintln!("[aiapp-status] {status_summary}");
        Ok(())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(scoped_file_bridge_plugin())
        .manage(AppState::default())
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                let state = window.state::<AppState>();
                let targets = state.registry.release_window(window.label());
                if !targets.is_empty() {
                    let adapter = active_adapter();
                    for target in targets {
                        let _ = adapter.release_authorized(&target);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            select_scoped_file,
            read_scoped_file,
            release_scoped_file,
            get_host_capabilities,
            update_window_status_title
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_status_summary_accepts_valid_summary() {
        assert!(validate_status_summary("ready=1|mode=normal|ver=1.1.0", "android").is_ok());
        let max_len = "a".repeat(MAX_STATUS_SUMMARY_BYTES);
        assert!(validate_status_summary(&max_len, "desktop").is_ok());
    }

    #[test]
    fn validate_status_summary_rejects_empty_control_chars_and_oversized() {
        let empty_err = validate_status_summary("", "android").unwrap_err();
        assert_eq!(empty_err.code, NativeFsErrorCode::InvalidInput);

        let newline_err = validate_status_summary("ready=1\nmode=normal", "android").unwrap_err();
        assert_eq!(newline_err.code, NativeFsErrorCode::InvalidInput);

        let esc_err = validate_status_summary("ready=1\x1b[31m", "ios").unwrap_err();
        assert_eq!(esc_err.code, NativeFsErrorCode::InvalidInput);

        let oversized = "a".repeat(MAX_STATUS_SUMMARY_BYTES + 1);
        let oversized_err = validate_status_summary(&oversized, "desktop").unwrap_err();
        assert_eq!(oversized_err.code, NativeFsErrorCode::InvalidInput);
    }
}
