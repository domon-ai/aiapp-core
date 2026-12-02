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

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Compute the lowercase 64-character hex SHA-256 digest of `input` (FIPS 180-4).
#[allow(dead_code)]
pub fn sha256_hex_full(input: &[u8]) -> String {
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let bit_len = (input.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(input.len() + 72);
    padded.extend_from_slice(input);
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for block in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            let j = i * 4;
            w[i] = u32::from_be_bytes([block[j], block[j + 1], block[j + 2], block[j + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut out = String::with_capacity(64);
    for word in state {
        use std::fmt::Write;
        let _ = write!(&mut out, "{word:08x}");
    }
    out
}

/// Compute the 16-character lowercase hex SHA-256 fingerprint prefix of a handle.
#[allow(dead_code)]
pub fn handle_fingerprint_16(handle: &str) -> String {
    sha256_hex_full(handle.as_bytes())[..16].to_string()
}

#[cfg(target_os = "ios")]
fn ios_bridge_obs_enabled() -> bool {
    std::env::var("AIAPP_IOS_BRIDGE_OBS").as_deref() == Ok("1")
}

#[cfg(target_os = "ios")]
fn native_fs_error_code_str(code: NativeFsErrorCode) -> &'static str {
    match code {
        NativeFsErrorCode::Unsupported => "unsupported",
        NativeFsErrorCode::Cancelled => "cancelled",
        NativeFsErrorCode::PickerUnavailable => "picker_unavailable",
        NativeFsErrorCode::Unauthorized => "unauthorized",
        NativeFsErrorCode::HandleReleased => "handle_released",
        NativeFsErrorCode::ScopeMismatch => "scope_mismatch",
        NativeFsErrorCode::InvalidInput => "invalid_input",
        NativeFsErrorCode::IoError => "io_error",
    }
}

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
async fn select_scoped_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<SelectFileResponse, NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name().to_string();
    let platform_for_err = platform.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || adapter.pick_file())
        .await
        .map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                platform_for_err,
                format!("select_scoped_file task join error: {e}"),
            )
        })??;
    match picked {
        None => Ok(SelectFileResponse::Cancelled { platform }),
        Some(selection) => {
            let display_name = selection
                .display_name
                .or_else(|| selection.target.display_name());
            let handle = state
                .registry
                .mint(window.label(), DEFAULT_APP_SCOPE, selection.target)?;
            #[cfg(target_os = "android")]
            eprintln!("[aiapp-bridge] select_minted handle={handle}");
            #[cfg(target_os = "ios")]
            if ios_bridge_obs_enabled() {
                eprintln!(
                    "[aiapp-bridge:ios] select_minted fp={}",
                    handle_fingerprint_16(&handle)
                );
            }
            Ok(SelectFileResponse::Selected {
                handle,
                display_name,
                platform,
            })
        }
    }
}

async fn read_scoped_file_inner(
    window: &WebviewWindow,
    state: &State<'_, AppState>,
    file_ref: &str,
) -> Result<ReadFileResponse, NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name().to_string();
    let target = state
        .registry
        .resolve(window.label(), DEFAULT_APP_SCOPE, file_ref)?;
    let platform_for_err = platform.clone();
    let raw_bytes = tauri::async_runtime::spawn_blocking(move || adapter.read_authorized(&target))
        .await
        .map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                platform_for_err,
                format!("read_scoped_file task join error: {e}"),
            )
        })??;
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

/// Read an authorized file strictly via its opaque `aiapp-file-ref://<uuid>` handle.
#[tauri::command]
async fn read_scoped_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    file_ref: String,
) -> Result<ReadFileResponse, NativeFsError> {
    let result = read_scoped_file_inner(&window, &state, &file_ref).await;
    #[cfg(target_os = "ios")]
    if ios_bridge_obs_enabled() {
        match &result {
            Ok(res) => {
                eprintln!(
                    "[aiapp-bridge:ios] read_ok fp={} bytes={}",
                    handle_fingerprint_16(&file_ref),
                    res.utf8_bytes
                );
            }
            Err(err) => {
                eprintln!(
                    "[aiapp-bridge:ios] read_denied fp={} code={}",
                    handle_fingerprint_16(&file_ref),
                    native_fs_error_code_str(err.code)
                );
            }
        }
    }
    result
}

/// Release a previously minted handle and revoke any underlying platform authorization.
#[tauri::command]
async fn release_scoped_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    file_ref: String,
) -> Result<ReleaseFileResponse, NativeFsError> {
    let adapter = active_adapter();
    let platform = adapter.platform_name().to_string();
    let target = state
        .registry
        .release(window.label(), DEFAULT_APP_SCOPE, &file_ref)?;
    let platform_for_err = platform.clone();
    tauri::async_runtime::spawn_blocking(move || adapter.release_authorized(&target))
        .await
        .map_err(|e| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                platform_for_err,
                format!("release_scoped_file task join error: {e}"),
            )
        })??;
    #[cfg(target_os = "android")]
    eprintln!("[aiapp-bridge] release_ok handle={file_ref}");
    #[cfg(target_os = "ios")]
    if ios_bridge_obs_enabled() {
        eprintln!(
            "[aiapp-bridge:ios] release_ok fp={}",
            handle_fingerprint_16(&file_ref)
        );
    }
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

    #[test]
    fn sha256_hex_full_matches_nist_vectors() {
        assert_eq!(
            sha256_hex_full(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex_full(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex_full(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn handle_fingerprint_16_matches_web_crypto_sha256_prefix() {
        let handle = "aiapp-file-ref://00000000-0000-0000-0000-000000000000";
        let full = sha256_hex_full(handle.as_bytes());
        assert_eq!(full.len(), 64);
        assert_eq!(
            full,
            "0e438894e9d6cdc12bfd271830e24c00f70eeacf9fc4e70ab18d06c825ccf20c"
        );
        assert_eq!(handle_fingerprint_16(handle), "0e438894e9d6cdc1");
    }
}
