use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use tauri_desktop_lib::fs_desktop::DesktopFsAdapter;
use tauri_desktop_lib::grant_registry::ScopedFileRegistry;
use tauri_desktop_lib::native_bridge_registration_summary;
use tauri_desktop_lib::platform_fs::{
    decode_base64, encode_base64, AuthorizedTarget, NativeFsErrorCode, PlatformFsAdapter,
};

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard {
    saved: Vec<(&'static str, Option<String>)>,
}

impl EnvGuard {
    fn capture(keys: &[&'static str]) -> Self {
        let saved = keys
            .iter()
            .map(|&k| (k, std::env::var(k).ok()))
            .collect();
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (k, val) in self.saved.drain(..) {
            match val {
                Some(v) => std::env::set_var(k, v),
                None => std::env::remove_var(k),
            }
        }
    }
}

#[test]
fn registry_enforces_window_isolation_release_and_arbitrary_path_denial() {
    let registry = ScopedFileRegistry::new();
    let target_main = AuthorizedTarget::DesktopPath {
        path: PathBuf::from("/tmp/aiapp-r7-main.txt"),
    };
    let target_other = AuthorizedTarget::DesktopPath {
        path: PathBuf::from("/tmp/aiapp-r7-other.txt"),
    };

    let h_main = registry
        .mint("main", "device-file-reader", target_main.clone())
        .expect("mint for main window should succeed");
    let h_other = registry
        .mint("other", "device-file-reader", target_other.clone())
        .expect("mint for other window should succeed");

    assert_eq!(registry.active_count(), 2);

    // Matching window + app_scope resolves
    assert_eq!(
        registry.resolve("main", "device-file-reader", &h_main),
        Ok(target_main)
    );

    // Cross-window access rejected with ScopeMismatch
    let cross_win = registry
        .resolve("other", "device-file-reader", &h_main)
        .expect_err("cross-window resolve must fail");
    assert_eq!(cross_win.code, NativeFsErrorCode::ScopeMismatch);

    // Cross-app access rejected with ScopeMismatch
    let cross_app = registry
        .resolve("main", "other-plugin", &h_main)
        .expect_err("cross-app resolve must fail");
    assert_eq!(cross_app.code, NativeFsErrorCode::ScopeMismatch);

    // Arbitrary path rejected with Unauthorized
    let arb = registry
        .resolve("main", "device-file-reader", "/etc/hostname")
        .expect_err("arbitrary path must fail");
    assert_eq!(arb.code, NativeFsErrorCode::Unauthorized);

    // Unknown handle rejected with Unauthorized
    let unknown = registry
        .resolve(
            "main",
            "device-file-reader",
            "aiapp-file-ref://00000000-0000-0000-0000-000000000000",
        )
        .expect_err("unknown handle must fail");
    assert_eq!(unknown.code, NativeFsErrorCode::Unauthorized);

    // Explicit release transitions handle to HandleReleased
    registry
        .release("main", "device-file-reader", &h_main)
        .expect("release should succeed");
    assert_eq!(registry.active_count(), 1);

    let after_release = registry
        .resolve("main", "device-file-reader", &h_main)
        .expect_err("released handle must fail");
    assert_eq!(after_release.code, NativeFsErrorCode::HandleReleased);

    let double_release = registry
        .release("main", "device-file-reader", &h_main)
        .expect_err("releasing already-released handle must fail");
    assert_eq!(double_release.code, NativeFsErrorCode::HandleReleased);

    // Other window's handle remains valid until its window is destroyed/released
    assert_eq!(
        registry.resolve("other", "device-file-reader", &h_other),
        Ok(target_other)
    );

    // Window destruction cleanup releases remaining handles for that window
    registry.release_window("other");
    assert_eq!(registry.active_count(), 0);
    let after_win_close = registry
        .resolve("other", "device-file-reader", &h_other)
        .expect_err("handle released on window close must fail");
    assert_eq!(after_win_close.code, NativeFsErrorCode::HandleReleased);
}

#[cfg(target_os = "linux")]
#[test]
fn desktop_adapter_returns_picker_unavailable_without_display_or_picker_binary() {
    let _lock = ENV_LOCK.lock().expect("env lock poisoned");
    let _guard = EnvGuard::capture(&["DISPLAY", "WAYLAND_DISPLAY", "PATH"]);

    let adapter = DesktopFsAdapter;

    // 1. Neither DISPLAY nor WAYLAND_DISPLAY set -> PickerUnavailable (never Cancelled)
    std::env::remove_var("DISPLAY");
    std::env::remove_var("WAYLAND_DISPLAY");
    let err_no_display = adapter
        .pick_file()
        .expect_err("missing display must return Err(PickerUnavailable), not Ok(None)");
    assert_eq!(err_no_display.code, NativeFsErrorCode::PickerUnavailable);

    // 2. DISPLAY set, but PATH has no zenity or kdialog -> PickerUnavailable (never Cancelled)
    std::env::set_var("DISPLAY", ":99");
    std::env::set_var("PATH", "/nonexistent-empty-bin-dir");
    let err_no_picker = adapter
        .pick_file()
        .expect_err("missing zenity/kdialog must return Err(PickerUnavailable), not Ok(None)");
    assert_eq!(err_no_picker.code, NativeFsErrorCode::PickerUnavailable);
}

#[cfg(target_os = "linux")]
#[test]
fn desktop_adapter_reads_utf8_bytes_and_rejects_directories() {
    let adapter = DesktopFsAdapter;
    let temp_dir = std::env::temp_dir().join(format!("aiapp-r7-rs-test-{}", std::process::id()));
    fs::create_dir_all(&temp_dir).expect("create temp dir");
    let file_path = temp_dir.join("sample-utf8.txt");
    let expected = "你好世界🌍-aiapp-r7\n";
    fs::write(&file_path, expected.as_bytes()).expect("write temp file");

    let target = AuthorizedTarget::DesktopPath {
        path: file_path.clone(),
    };
    let bytes = adapter
        .read_authorized(&target)
        .expect("read_authorized should read regular file");
    assert_eq!(bytes, expected.as_bytes());
    assert!(bytes.len() > expected.chars().count());

    adapter
        .release_authorized(&target)
        .expect("release_authorized should succeed");

    let dir_target = AuthorizedTarget::DesktopPath {
        path: temp_dir.clone(),
    };
    let dir_err = adapter
        .read_authorized(&dir_target)
        .expect_err("read_authorized must reject directories");
    assert_eq!(dir_err.code, NativeFsErrorCode::InvalidInput);

    let missing_target = AuthorizedTarget::DesktopPath {
        path: temp_dir.join("does-not-exist.txt"),
    };
    let missing_err = adapter
        .read_authorized(&missing_target)
        .expect_err("read_authorized must fail on missing file");
    assert_eq!(missing_err.code, NativeFsErrorCode::IoError);

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn native_bridge_registration_summary_lists_all_host_bridges() {
    let summary = native_bridge_registration_summary();
    assert!(!summary.is_empty());
    assert!(summary.contains("scoped-file"));
    assert!(summary.contains("com.aiapp.scopedfile.ScopedFilePlugin"));
    assert!(summary.contains("init_plugin_scoped_file"));
    assert!(summary.contains("DesktopFsAdapter"));
}

#[test]
fn platform_fs_base64_roundtrip_and_validation() {
    let vectors: &[(&[u8], &str)] = &[
        (b"", ""),
        (b"f", "Zg=="),
        (b"fo", "Zm8="),
        (b"foo", "Zm9v"),
        (b"foob", "Zm9vYg=="),
        (b"fooba", "Zm9vYmE="),
        (b"foobar", "Zm9vYmFy"),
    ];
    for (raw, expected) in vectors {
        let encoded = encode_base64(raw);
        assert_eq!(encoded, *expected);
        let decoded = decode_base64(&encoded).expect("valid base64 must decode");
        assert_eq!(decoded, *raw);
    }

    let all_bytes: Vec<u8> = (0u8..=255).collect();
    let encoded_bytes = encode_base64(&all_bytes);
    let decoded_bytes = decode_base64(&encoded_bytes).expect("binary roundtrip must decode");
    assert_eq!(decoded_bytes, all_bytes);

    let utf8_sample = "你好世界🌍-aiapp-r7\n".as_bytes();
    let encoded_utf8 = encode_base64(utf8_sample);
    let decoded_utf8 = decode_base64(&encoded_utf8).expect("utf8 roundtrip must decode");
    assert_eq!(decoded_utf8, utf8_sample);

    assert!(decode_base64("abc").is_err());
    assert!(decode_base64("ab$d").is_err());
    assert!(decode_base64("a=cd").is_err());
}
