use std::sync::{Arc, OnceLock, RwLock};

use serde::{Deserialize, Serialize};

use crate::platform_fs::{
    decode_base64, AuthorizedTarget, NativeFileSelection, NativeFsError, NativeFsErrorCode,
    PlatformFsAdapter,
};

const PLATFORM_NAME: &str = "android-saf";
const CONTENT_URI_SCHEME: &str = "content://";

/// Bridge trait implemented by the Tauri v2 Android mobile plugin (`ScopedFilePlugin.kt`)
/// via JNI / Tauri plugin handle callbacks.
pub trait ScopedFileAndroidBridge: Send + Sync {
    fn select_scoped_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError>;
    fn read_scoped_uri(&self, uri: &str) -> Result<Vec<u8>, NativeFsError>;
    fn release_scoped_uri(&self, uri: &str) -> Result<(), NativeFsError>;
}

static ANDROID_BRIDGE_SLOT: OnceLock<RwLock<Option<Arc<dyn ScopedFileAndroidBridge>>>> =
    OnceLock::new();

fn bridge_slot() -> &'static RwLock<Option<Arc<dyn ScopedFileAndroidBridge>>> {
    ANDROID_BRIDGE_SLOT.get_or_init(|| RwLock::new(None))
}

/// Register the Android SAF plugin bridge (called during Tauri Android plugin initialization).
#[allow(dead_code)]
pub fn register_android_bridge(bridge: Arc<dyn ScopedFileAndroidBridge>) -> Result<(), NativeFsError> {
    let mut guard = bridge_slot().write().map_err(|_| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            PLATFORM_NAME,
            "android SAF bridge lock poisoned",
        )
    })?;
    *guard = Some(bridge);
    Ok(())
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn get_android_bridge() -> Result<Arc<dyn ScopedFileAndroidBridge>, NativeFsError> {
    let guard = bridge_slot().read().map_err(|_| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            PLATFORM_NAME,
            "android SAF bridge lock poisoned",
        )
    })?;
    guard.clone().ok_or_else(|| {
        NativeFsError::new(
            NativeFsErrorCode::PickerUnavailable,
            PLATFORM_NAME,
            "ScopedFilePlugin Android bridge is not registered",
        )
    })
}

/// Serde response payload from Kotlin `ScopedFilePlugin.selectScopedFile`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidSelectResult {
    pub status: String,
    #[serde(default)]
    pub uri: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
}

/// Serde request payload for Kotlin `ScopedFilePlugin.readScopedUri` and `releaseScopedUri`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidUriArgs {
    pub uri: String,
}

/// Serde response payload from Kotlin `ScopedFilePlugin.readScopedUri`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidReadResult {
    pub base64: String,
    #[serde(default)]
    pub utf8_bytes: Option<usize>,
}

/// Serde response payload from Kotlin `ScopedFilePlugin.releaseScopedUri`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AndroidReleaseResult {
    pub released: bool,
    #[serde(default)]
    pub uri: Option<String>,
}

/// Decode Kotlin `selectScopedFile` JSON payload into `Option<NativeFileSelection>`.
pub fn decode_select_result(
    result: AndroidSelectResult,
) -> Result<Option<NativeFileSelection>, NativeFsError> {
    match result.status.as_str() {
        "cancelled" => Ok(None),
        "selected" => {
            let uri = result.uri.ok_or_else(|| {
                NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    PLATFORM_NAME,
                    "selected response missing uri",
                )
            })?;
            validate_saf_uri(&uri)?;
            Ok(Some(NativeFileSelection {
                target: AuthorizedTarget::AndroidSafUri {
                    uri,
                    display_name: result.display_name.clone(),
                },
                display_name: result.display_name,
            }))
        }
        other => Err(NativeFsError::new(
            NativeFsErrorCode::IoError,
            PLATFORM_NAME,
            format!("unexpected selectScopedFile status '{other}'"),
        )),
    }
}

/// Decode Kotlin `readScopedUri` JSON payload into raw file bytes using `decode_base64`.
pub fn decode_read_result(result: AndroidReadResult) -> Result<Vec<u8>, NativeFsError> {
    let bytes = decode_base64(&result.base64).map_err(|err| {
        NativeFsError::new(
            NativeFsErrorCode::IoError,
            PLATFORM_NAME,
            format!("invalid base64 in readScopedUri response: {err}"),
        )
    })?;
    if let Some(expected_len) = result.utf8_bytes {
        if bytes.len() != expected_len {
            return Err(NativeFsError::new(
                NativeFsErrorCode::IoError,
                PLATFORM_NAME,
                format!(
                    "readScopedUri byte length mismatch (expected {expected_len}, got {})",
                    bytes.len()
                ),
            ));
        }
    }
    Ok(bytes)
}

/// Map Kotlin `ScopedFilePlugin` rejection messages into structured `NativeFsError`.
pub fn map_plugin_error_message(message: &str) -> NativeFsError {
    let code = if message.contains("already released") {
        NativeFsErrorCode::HandleReleased
    } else if message.starts_with("Unauthorized") || message.starts_with("Permission denied") {
        NativeFsErrorCode::Unauthorized
    } else if message.starts_with("Invalid arguments") {
        NativeFsErrorCode::InvalidInput
    } else if message.contains("unavailable") || message.contains("no activity") {
        NativeFsErrorCode::PickerUnavailable
    } else {
        NativeFsErrorCode::IoError
    };
    NativeFsError::new(code, PLATFORM_NAME, message)
}

/// Tauri v2 Android mobile plugin bridge backed by `tauri::plugin::PluginHandle<R>`.
#[cfg(target_os = "android")]
pub struct TauriAndroidPluginBridge<R: tauri::Runtime>(pub tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "android")]
impl<R: tauri::Runtime> ScopedFileAndroidBridge for TauriAndroidPluginBridge<R> {
    fn select_scoped_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
        let res = self
            .0
            .run_mobile_plugin::<AndroidSelectResult>("selectScopedFile", ())
            .map_err(|e| map_plugin_error_message(&e.to_string()))?;
        decode_select_result(res)
    }

    fn read_scoped_uri(&self, uri: &str) -> Result<Vec<u8>, NativeFsError> {
        validate_saf_uri(uri)?;
        let res = self
            .0
            .run_mobile_plugin::<AndroidReadResult>(
                "readScopedUri",
                AndroidUriArgs {
                    uri: uri.to_string(),
                },
            )
            .map_err(|e| map_plugin_error_message(&e.to_string()))?;
        decode_read_result(res)
    }

    fn release_scoped_uri(&self, uri: &str) -> Result<(), NativeFsError> {
        validate_saf_uri(uri)?;
        let res = self
            .0
            .run_mobile_plugin::<AndroidReleaseResult>(
                "releaseScopedUri",
                AndroidUriArgs {
                    uri: uri.to_string(),
                },
            )
            .map_err(|e| map_plugin_error_message(&e.to_string()))?;
        if !res.released {
            return Err(NativeFsError::new(
                NativeFsErrorCode::IoError,
                PLATFORM_NAME,
                "releaseScopedUri returned released=false",
            ));
        }
        Ok(())
    }
}

/// Register the Tauri v2 Android `ScopedFilePlugin` handle as the active `ScopedFileAndroidBridge`.
#[cfg(target_os = "android")]
pub fn register_tauri_android_plugin<R: tauri::Runtime>(
    handle: tauri::plugin::PluginHandle<R>,
) -> Result<(), NativeFsError> {
    register_android_bridge(Arc::new(TauriAndroidPluginBridge(handle)))
}

/// Validate that a target string is a non-empty Android SAF `content://` URI.
/// Explicitly rejects `file://` URIs and raw filesystem paths (e.g. `/sdcard/...`).
pub fn validate_saf_uri(uri: &str) -> Result<(), NativeFsError> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            PLATFORM_NAME,
            "empty URI is not allowed",
        ));
    }
    if !trimmed.starts_with(CONTENT_URI_SCHEME) {
        return Err(NativeFsError::new(
            NativeFsErrorCode::Unauthorized,
            PLATFORM_NAME,
            "unauthorized URI: only content:// SAF URIs are permitted",
        ));
    }
    if trimmed.len() == CONTENT_URI_SCHEME.len() {
        return Err(NativeFsError::new(
            NativeFsErrorCode::InvalidInput,
            PLATFORM_NAME,
            "malformed content:// URI with empty authority/path",
        ));
    }
    Ok(())
}

/// Android Storage Access Framework (SAF) adapter (`content://` URIs).
#[derive(Debug, Default)]
pub struct AndroidSafAdapter;

impl PlatformFsAdapter for AndroidSafAdapter {
    fn platform_name(&self) -> &'static str {
        PLATFORM_NAME
    }

    fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
        #[cfg(target_os = "android")]
        {
            let bridge = get_android_bridge()?;
            let selection = bridge.select_scoped_file()?;
            match &selection {
                Some(sel) => match &sel.target {
                    AuthorizedTarget::AndroidSafUri { uri, .. } => {
                        validate_saf_uri(uri)?;
                        eprintln!("[aiapp-bridge:android] pick_file selected scheme=content");
                    }
                    _ => {
                        return Err(NativeFsError::new(
                            NativeFsErrorCode::InvalidInput,
                            PLATFORM_NAME,
                            "android SAF bridge returned non-Android target",
                        ))
                    }
                },
                None => {
                    eprintln!("[aiapp-bridge:android] pick_file cancelled");
                }
            }
            Ok(selection)
        }
        #[cfg(not(target_os = "android"))]
        {
            Err(NativeFsError::new(
                NativeFsErrorCode::Unsupported,
                PLATFORM_NAME,
                "Android SAF picker is only supported on Android targets",
            ))
        }
    }

    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<Vec<u8>, NativeFsError> {
        let uri = match target {
            AuthorizedTarget::AndroidSafUri { uri, .. } => uri,
            _ => {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    PLATFORM_NAME,
                    "unsupported target variant for android-saf",
                ))
            }
        };

        validate_saf_uri(uri)?;

        #[cfg(target_os = "android")]
        {
            let bridge = get_android_bridge()?;
            let bytes = bridge.read_scoped_uri(uri)?;
            eprintln!(
                "[aiapp-bridge:android] read_authorized bytes={}",
                bytes.len()
            );
            Ok(bytes)
        }
        #[cfg(not(target_os = "android"))]
        {
            Err(NativeFsError::new(
                NativeFsErrorCode::Unsupported,
                PLATFORM_NAME,
                "Android SAF read is only supported on Android targets",
            ))
        }
    }

    fn release_authorized(&self, target: &AuthorizedTarget) -> Result<(), NativeFsError> {
        let uri = match target {
            AuthorizedTarget::AndroidSafUri { uri, .. } => uri,
            _ => {
                return Err(NativeFsError::new(
                    NativeFsErrorCode::InvalidInput,
                    PLATFORM_NAME,
                    "unsupported target variant for android-saf",
                ))
            }
        };

        validate_saf_uri(uri)?;

        #[cfg(target_os = "android")]
        {
            let bridge = get_android_bridge()?;
            bridge.release_scoped_uri(uri)?;
            eprintln!("[aiapp-bridge:android] release_authorized ok");
            Ok(())
        }
        #[cfg(not(target_os = "android"))]
        {
            Err(NativeFsError::new(
                NativeFsErrorCode::Unsupported,
                PLATFORM_NAME,
                "Android SAF release is only supported on Android targets",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::Mutex;

    struct MockAndroidBridge {
        files: Mutex<HashMap<String, Vec<u8>>>,
    }

    impl ScopedFileAndroidBridge for MockAndroidBridge {
        fn select_scoped_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
            let uri = "content://com.android.externalstorage.documents/document/primary%3ADownload%2Fsample.txt".to_string();
            Ok(Some(NativeFileSelection {
                target: AuthorizedTarget::AndroidSafUri {
                    uri,
                    display_name: Some("sample.txt".to_string()),
                },
                display_name: Some("sample.txt".to_string()),
            }))
        }

        fn read_scoped_uri(&self, uri: &str) -> Result<Vec<u8>, NativeFsError> {
            validate_saf_uri(uri)?;
            let guard = self.files.lock().expect("mock lock");
            guard.get(uri).cloned().ok_or_else(|| {
                NativeFsError::new(
                    NativeFsErrorCode::Unauthorized,
                    PLATFORM_NAME,
                    "URI not granted in mock bridge",
                )
            })
        }

        fn release_scoped_uri(&self, uri: &str) -> Result<(), NativeFsError> {
            validate_saf_uri(uri)?;
            let mut guard = self.files.lock().expect("mock lock");
            guard.remove(uri);
            Ok(())
        }
    }

    #[test]
    fn validates_content_uri_and_rejects_file_and_raw_paths() {
        assert!(validate_saf_uri(
            "content://com.android.providers.downloads.documents/document/42"
        )
        .is_ok());

        let file_err = validate_saf_uri("file:///sdcard/Download/secret.txt").unwrap_err();
        assert_eq!(file_err.code, NativeFsErrorCode::Unauthorized);

        let raw_err = validate_saf_uri("/sdcard/Download/secret.txt").unwrap_err();
        assert_eq!(raw_err.code, NativeFsErrorCode::Unauthorized);

        let empty_err = validate_saf_uri("   ").unwrap_err();
        assert_eq!(empty_err.code, NativeFsErrorCode::InvalidInput);

        let bare_scheme_err = validate_saf_uri("content://").unwrap_err();
        assert_eq!(bare_scheme_err.code, NativeFsErrorCode::InvalidInput);
    }

    #[test]
    fn adapter_rejects_file_uri_and_raw_path_even_on_non_android() {
        let adapter = AndroidSafAdapter;

        let file_target = AuthorizedTarget::AndroidSafUri {
            uri: "file:///data/local/tmp/test.txt".to_string(),
            display_name: None,
        };
        assert_eq!(
            adapter.read_authorized(&file_target).unwrap_err().code,
            NativeFsErrorCode::Unauthorized
        );
        assert_eq!(
            adapter.release_authorized(&file_target).unwrap_err().code,
            NativeFsErrorCode::Unauthorized
        );

        let raw_target = AuthorizedTarget::AndroidSafUri {
            uri: "/sdcard/test.txt".to_string(),
            display_name: None,
        };
        assert_eq!(
            adapter.read_authorized(&raw_target).unwrap_err().code,
            NativeFsErrorCode::Unauthorized
        );

        let desktop_target = AuthorizedTarget::DesktopPath {
            path: PathBuf::from("/tmp/test.txt"),
        };
        assert_eq!(
            adapter.read_authorized(&desktop_target).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn non_android_returns_unsupported_for_valid_content_uri() {
        let adapter = AndroidSafAdapter;
        assert_eq!(
            adapter.pick_file().unwrap_err().code,
            NativeFsErrorCode::Unsupported
        );
        let valid_target = AuthorizedTarget::AndroidSafUri {
            uri: "content://com.android.providers.downloads.documents/document/1".to_string(),
            display_name: Some("doc.txt".to_string()),
        };
        assert_eq!(
            adapter.read_authorized(&valid_target).unwrap_err().code,
            NativeFsErrorCode::Unsupported
        );
        assert_eq!(
            adapter.release_authorized(&valid_target).unwrap_err().code,
            NativeFsErrorCode::Unsupported
        );
    }

    #[test]
    fn bridge_slot_dispatches_select_read_and_release() {
        let uri = "content://com.android.externalstorage.documents/document/primary%3ADownload%2Fsample.txt".to_string();
        let mut map = HashMap::new();
        map.insert(uri.clone(), b"hello saf".to_vec());
        let mock = Arc::new(MockAndroidBridge {
            files: Mutex::new(map),
        });
        register_android_bridge(mock).expect("register bridge");
        let bridge = get_android_bridge().expect("get bridge");

        let selected = bridge.select_scoped_file().unwrap().unwrap();
        assert_eq!(selected.display_name.as_deref(), Some("sample.txt"));
        assert_eq!(bridge.read_scoped_uri(&uri).unwrap(), b"hello saf");
        bridge.release_scoped_uri(&uri).unwrap();
        assert_eq!(
            bridge.read_scoped_uri(&uri).unwrap_err().code,
            NativeFsErrorCode::Unauthorized
        );
    }

    #[test]
    fn android_select_result_serde_and_decode() {
        let selected_json = r#"{"status":"selected","uri":"content://com.android.providers.downloads.documents/document/7","displayName":"notes.txt"}"#;
        let parsed: AndroidSelectResult = serde_json::from_str(selected_json).expect("parse selected");
        let selection = decode_select_result(parsed)
            .expect("decode selected")
            .expect("some selection");
        assert_eq!(selection.display_name.as_deref(), Some("notes.txt"));
        assert_eq!(
            selection.target,
            AuthorizedTarget::AndroidSafUri {
                uri: "content://com.android.providers.downloads.documents/document/7".to_string(),
                display_name: Some("notes.txt".to_string()),
            }
        );

        let cancelled_json = r#"{"status":"cancelled"}"#;
        let cancelled: AndroidSelectResult =
            serde_json::from_str(cancelled_json).expect("parse cancelled");
        assert!(decode_select_result(cancelled).expect("decode cancelled").is_none());

        let bad_scheme_json = r#"{"status":"selected","uri":"file:///sdcard/secret.txt"}"#;
        let bad_scheme: AndroidSelectResult =
            serde_json::from_str(bad_scheme_json).expect("parse bad scheme");
        assert_eq!(
            decode_select_result(bad_scheme).unwrap_err().code,
            NativeFsErrorCode::Unauthorized
        );

        let missing_uri = AndroidSelectResult {
            status: "selected".to_string(),
            uri: None,
            display_name: None,
        };
        assert_eq!(
            decode_select_result(missing_uri).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );
    }

    #[test]
    fn android_read_result_serde_and_base64_decode() {
        let payload = "你好世界🌍-saf".as_bytes();
        let encoded = crate::platform_fs::encode_base64(payload);
        let json = format!(r#"{{"base64":"{}","utf8Bytes":{}}}"#, encoded, payload.len());
        let parsed: AndroidReadResult = serde_json::from_str(&json).expect("parse read result");
        let decoded = decode_read_result(parsed).expect("decode read result");
        assert_eq!(decoded, payload);

        let mismatch = AndroidReadResult {
            base64: encoded,
            utf8_bytes: Some(payload.len() + 1),
        };
        assert_eq!(
            decode_read_result(mismatch).unwrap_err().code,
            NativeFsErrorCode::IoError
        );

        let invalid_b64 = AndroidReadResult {
            base64: "not*valid*base64!".to_string(),
            utf8_bytes: None,
        };
        assert_eq!(
            decode_read_result(invalid_b64).unwrap_err().code,
            NativeFsErrorCode::IoError
        );
    }

    #[test]
    fn android_uri_args_and_release_result_serde_roundtrip() {
        let args = AndroidUriArgs {
            uri: "content://com.android.externalstorage.documents/document/12".to_string(),
        };
        let args_json = serde_json::to_string(&args).expect("serialize args");
        let args_back: AndroidUriArgs = serde_json::from_str(&args_json).expect("deserialize args");
        assert_eq!(args, args_back);

        let rel_json = r#"{"released":true,"uri":"content://com.android.externalstorage.documents/document/12"}"#;
        let rel: AndroidReleaseResult = serde_json::from_str(rel_json).expect("parse release");
        assert!(rel.released);
        assert_eq!(
            rel.uri.as_deref(),
            Some("content://com.android.externalstorage.documents/document/12")
        );
    }

    #[test]
    fn maps_kotlin_plugin_error_messages() {
        assert_eq!(
            map_plugin_error_message("Unauthorized: URI has not been granted or was already released").code,
            NativeFsErrorCode::HandleReleased
        );
        assert_eq!(
            map_plugin_error_message("Unauthorized URI: only content:// URIs are permitted").code,
            NativeFsErrorCode::Unauthorized
        );
        assert_eq!(
            map_plugin_error_message("Invalid arguments: missing uri").code,
            NativeFsErrorCode::InvalidInput
        );
    }

    #[test]
    fn post_release_and_invalid_uri_behavior() {
        let uri = "content://com.android.externalstorage.documents/document/primary%3ADownload%2Fr12.txt".to_string();
        let mut map = HashMap::new();
        map.insert(uri.clone(), b"r12-payload".to_vec());
        let mock = MockAndroidBridge {
            files: Mutex::new(map),
        };

        assert_eq!(mock.read_scoped_uri(&uri).unwrap(), b"r12-payload");
        mock.release_scoped_uri(&uri).unwrap();
        assert_eq!(
            mock.read_scoped_uri(&uri).unwrap_err().code,
            NativeFsErrorCode::Unauthorized
        );

        assert_eq!(
            mock.release_scoped_uri("file:///sdcard/r12.txt")
                .unwrap_err()
                .code,
            NativeFsErrorCode::Unauthorized
        );
        assert_eq!(
            mock.release_scoped_uri("content://").unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );

        let adapter = AndroidSafAdapter;
        let bare_target = AuthorizedTarget::AndroidSafUri {
            uri: "content://".to_string(),
            display_name: None,
        };
        assert_eq!(
            adapter.read_authorized(&bare_target).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );
        assert_eq!(
            adapter.release_authorized(&bare_target).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );
    }
}
