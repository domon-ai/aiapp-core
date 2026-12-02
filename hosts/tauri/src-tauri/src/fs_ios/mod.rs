use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};

use crate::platform_fs::{
    decode_base64, encode_base64, AuthorizedTarget, NativeFileSelection, NativeFsError,
    NativeFsErrorCode, PlatformFsAdapter,
};

const IOS_PLATFORM_NAME: &str = "ios-security-scoped";

fn ios_error(code: NativeFsErrorCode, message: impl Into<String>) -> NativeFsError {
    NativeFsError {
        code,
        platform: IOS_PLATFORM_NAME.to_string(),
        message: message.into(),
    }
}

/// Bridge trait connecting Rust `IosSecurityScopedAdapter` to the iOS Swift
/// `ScopedFilePlugin` (Tauri v2 mobile plugin / FFI bridge).
pub trait ScopedFileIosBridge: Send + Sync {
    /// Present `UIDocumentPickerViewController` and return a minimal security-scoped bookmark,
    /// or `Ok(None)` if the user cancelled.
    fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError>;

    /// Resolve `bookmark_data` with `URL(resolvingBookmarkData:options:.withoutUI:...)`,
    /// bracketed by `startAccessingSecurityScopedResource()` / `stopAccessingSecurityScopedResource()`.
    fn read_bookmark(&self, bookmark_data: &[u8]) -> Result<Vec<u8>, NativeFsError>;

    /// Remove `bookmark_data` from the active Swift `activeBookmarks` table and stop access.
    fn release_bookmark(&self, bookmark_data: &[u8]) -> Result<(), NativeFsError>;
}

static IOS_BRIDGE: OnceLock<Arc<dyn ScopedFileIosBridge>> = OnceLock::new();

/// Register the active iOS Swift bridge implementation (called during iOS plugin setup).
#[allow(dead_code)]
pub fn register_ios_bridge(bridge: Arc<dyn ScopedFileIosBridge>) -> Result<(), String> {
    IOS_BRIDGE
        .set(bridge)
        .map_err(|_| "ios-security-scoped bridge already registered".to_string())
}

/// Serde response payload from Swift `ScopedFilePlugin.selectScopedFile`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosSelectResult {
    pub status: String,
    #[serde(default)]
    pub bookmark_base64: Option<String>,
    #[serde(default)]
    pub display_name: Option<String>,
}

/// Serde request payload for Swift `ScopedFilePlugin.readScopedBookmark` and `releaseScopedBookmark`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosBookmarkArgs {
    pub bookmark_base64: String,
}

/// Serde response payload from Swift `ScopedFilePlugin.readScopedBookmark`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosReadResult {
    pub base64: String,
    #[serde(default)]
    pub utf8_bytes: Option<usize>,
    #[serde(default)]
    pub is_stale: Option<bool>,
}

/// Serde response payload from Swift `ScopedFilePlugin.releaseScopedBookmark`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IosReleaseResult {
    pub released: bool,
}

/// Encode raw security-scoped bookmark bytes into `IosBookmarkArgs` using RFC 4648 Base64.
pub fn encode_bookmark_args(bookmark_data: &[u8]) -> Result<IosBookmarkArgs, NativeFsError> {
    if bookmark_data.is_empty() {
        return Err(ios_error(
            NativeFsErrorCode::InvalidInput,
            "ios-security-scoped: bookmark_data must not be empty",
        ));
    }
    Ok(IosBookmarkArgs {
        bookmark_base64: encode_base64(bookmark_data),
    })
}

/// Decode Swift `selectScopedFile` JSON payload into `Option<NativeFileSelection>`.
pub fn decode_select_result(result: IosSelectResult) -> Result<Option<NativeFileSelection>, NativeFsError> {
    match result.status.as_str() {
        "cancelled" => Ok(None),
        "selected" => {
            let b64 = result.bookmark_base64.ok_or_else(|| {
                ios_error(
                    NativeFsErrorCode::InvalidInput,
                    "ios-security-scoped: selected response missing bookmarkBase64",
                )
            })?;
            if b64.is_empty() {
                return Err(ios_error(
                    NativeFsErrorCode::InvalidInput,
                    "ios-security-scoped: selected response has empty bookmarkBase64",
                ));
            }
            let bookmark_data = decode_base64(&b64).map_err(|err| {
                ios_error(
                    NativeFsErrorCode::InvalidInput,
                    format!("ios-security-scoped: invalid bookmarkBase64: {err}"),
                )
            })?;
            if bookmark_data.is_empty() {
                return Err(ios_error(
                    NativeFsErrorCode::InvalidInput,
                    "ios-security-scoped: decoded bookmark_data must not be empty",
                ));
            }
            Ok(Some(NativeFileSelection {
                target: AuthorizedTarget::IosSecurityScopedBookmark {
                    bookmark_data,
                    display_name: result.display_name.clone(),
                },
                display_name: result.display_name,
            }))
        }
        other => Err(ios_error(
            NativeFsErrorCode::IoError,
            format!("ios-security-scoped: unexpected selectScopedFile status '{other}'"),
        )),
    }
}

/// Decode Swift `readScopedBookmark` JSON payload into raw file bytes.
pub fn decode_read_result(result: IosReadResult) -> Result<Vec<u8>, NativeFsError> {
    let bytes = decode_base64(&result.base64).map_err(|err| {
        ios_error(
            NativeFsErrorCode::IoError,
            format!("ios-security-scoped: invalid base64 in readScopedBookmark response: {err}"),
        )
    })?;
    if let Some(expected_len) = result.utf8_bytes {
        if bytes.len() != expected_len {
            return Err(ios_error(
                NativeFsErrorCode::IoError,
                format!(
                    "ios-security-scoped: readScopedBookmark byte length mismatch (expected {expected_len}, got {})",
                    bytes.len()
                ),
            ));
        }
    }
    Ok(bytes)
}

/// Map Swift `ScopedFilePlugin` rejection messages into structured `NativeFsError`.
pub fn map_plugin_error_message(message: &str) -> NativeFsError {
    let code = if message.starts_with("PickerUnavailable:")
        || message.contains("already active")
    {
        NativeFsErrorCode::PickerUnavailable
    } else if message.starts_with("Unauthorized:") {
        NativeFsErrorCode::Unauthorized
    } else if message.starts_with("InvalidInput:") {
        NativeFsErrorCode::InvalidInput
    } else if message.starts_with("HandleReleased:") {
        NativeFsErrorCode::HandleReleased
    } else {
        NativeFsErrorCode::IoError
    };
    ios_error(code, message)
}

/// Tauri v2 iOS mobile plugin bridge backed by `tauri::plugin::PluginHandle<R>`.
#[cfg(target_os = "ios")]
pub struct TauriIosPluginBridge<R: tauri::Runtime>(pub tauri::plugin::PluginHandle<R>);

#[cfg(target_os = "ios")]
impl<R: tauri::Runtime> ScopedFileIosBridge for TauriIosPluginBridge<R> {
    fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
        let res: IosSelectResult = self
            .0
            .run_mobile_plugin("selectScopedFile", ())
            .map_err(|e| map_plugin_error_message(&e.to_string()))?;
        decode_select_result(res)
    }

    fn read_bookmark(&self, bookmark_data: &[u8]) -> Result<Vec<u8>, NativeFsError> {
        let args = encode_bookmark_args(bookmark_data)?;
        let res: IosReadResult = self
            .0
            .run_mobile_plugin("readScopedBookmark", args)
            .map_err(|e| map_plugin_error_message(&e.to_string()))?;
        decode_read_result(res)
    }

    fn release_bookmark(&self, bookmark_data: &[u8]) -> Result<(), NativeFsError> {
        let args = encode_bookmark_args(bookmark_data)?;
        let _res: IosReleaseResult = self
            .0
            .run_mobile_plugin("releaseScopedBookmark", args)
            .map_err(|e| map_plugin_error_message(&e.to_string()))?;
        Ok(())
    }
}

/// Register the Tauri v2 iOS `ScopedFilePlugin` handle as the active `ScopedFileIosBridge`.
#[cfg(target_os = "ios")]
pub fn register_tauri_ios_plugin<R: tauri::Runtime>(
    handle: tauri::plugin::PluginHandle<R>,
) -> Result<(), NativeFsError> {
    register_ios_bridge(Arc::new(TauriIosPluginBridge(handle)))
        .map_err(|msg| ios_error(NativeFsErrorCode::IoError, msg))
}

/// Validate that `target` is an `IosSecurityScopedBookmark` with non-empty `bookmark_data`.
pub fn validate_bookmark_target(target: &AuthorizedTarget) -> Result<(&[u8], Option<&str>), NativeFsError> {
    match target {
        AuthorizedTarget::IosSecurityScopedBookmark {
            bookmark_data,
            display_name,
        } => {
            if bookmark_data.is_empty() {
                return Err(ios_error(
                    NativeFsErrorCode::InvalidInput,
                    "ios-security-scoped: bookmark_data must not be empty",
                ));
            }
            Ok((bookmark_data.as_slice(), display_name.as_deref()))
        }
        _ => Err(ios_error(
            NativeFsErrorCode::InvalidInput,
            "ios-security-scoped: unsupported AuthorizedTarget variant",
        )),
    }
}

/// iOS Security-Scoped Bookmark adapter (`UIDocumentPickerViewController` + `NSURL` bookmark).
#[derive(Debug, Default)]
pub struct IosSecurityScopedAdapter;

impl IosSecurityScopedAdapter {
    #[cfg(target_os = "ios")]
    fn bridge(&self) -> Result<&Arc<dyn ScopedFileIosBridge>, NativeFsError> {
        IOS_BRIDGE.get().ok_or_else(|| {
            ios_error(
                NativeFsErrorCode::PickerUnavailable,
                "ios-security-scoped: ScopedFileIosBridge is not registered",
            )
        })
    }
}

impl PlatformFsAdapter for IosSecurityScopedAdapter {
    fn platform_name(&self) -> &'static str {
        IOS_PLATFORM_NAME
    }

    fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
        #[cfg(target_os = "ios")]
        {
            match self.bridge()?.pick_file() {
                Ok(selection) => {
                    eprintln!("[aiapp-bridge:ios] pick_file selected={}", selection.is_some());
                    Ok(selection)
                }
                Err(err) => {
                    eprintln!("[aiapp-bridge:ios] pick_file err code={:?}", err.code);
                    Err(err)
                }
            }
        }
        #[cfg(not(target_os = "ios"))]
        {
            eprintln!("[aiapp-bridge:ios] pick_file unsupported_host");
            Err(ios_error(
                NativeFsErrorCode::Unsupported,
                "ios-security-scoped: UIDocumentPickerViewController is only available on iOS",
            ))
        }
    }

    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<Vec<u8>, NativeFsError> {
        let (bookmark_data, _display_name) = validate_bookmark_target(target)?;

        #[cfg(target_os = "ios")]
        {
            match self.bridge()?.read_bookmark(bookmark_data) {
                Ok(bytes) => {
                    eprintln!("[aiapp-bridge:ios] read_authorized ok bytes={}", bytes.len());
                    Ok(bytes)
                }
                Err(err) => {
                    eprintln!("[aiapp-bridge:ios] read_authorized denied code={:?}", err.code);
                    Err(err)
                }
            }
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = bookmark_data;
            eprintln!("[aiapp-bridge:ios] read_authorized unsupported_host");
            Err(ios_error(
                NativeFsErrorCode::Unsupported,
                "ios-security-scoped: NSURL bookmark resolution is only available on iOS",
            ))
        }
    }

    fn release_authorized(&self, target: &AuthorizedTarget) -> Result<(), NativeFsError> {
        let (bookmark_data, _display_name) = validate_bookmark_target(target)?;

        #[cfg(target_os = "ios")]
        {
            match self.bridge()?.release_bookmark(bookmark_data) {
                Ok(()) => {
                    eprintln!("[aiapp-bridge:ios] release_authorized ok");
                    Ok(())
                }
                Err(err) => {
                    eprintln!("[aiapp-bridge:ios] release_authorized err code={:?}", err.code);
                    Err(err)
                }
            }
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = bookmark_data;
            eprintln!("[aiapp-bridge:ios] release_authorized unsupported_host");
            Err(ios_error(
                NativeFsErrorCode::Unsupported,
                "ios-security-scoped: bookmark release is only available on iOS",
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

    struct MockIosBridge {
        files: Mutex<HashMap<Vec<u8>, Vec<u8>>>,
    }

    impl MockIosBridge {
        fn new(bookmark: Vec<u8>, content: Vec<u8>) -> Self {
            let mut map = HashMap::new();
            map.insert(bookmark, content);
            Self {
                files: Mutex::new(map),
            }
        }
    }

    impl ScopedFileIosBridge for MockIosBridge {
        fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError> {
            let guard = self.files.lock().unwrap();
            if let Some((bookmark, _)) = guard.iter().next() {
                Ok(Some(NativeFileSelection {
                    target: AuthorizedTarget::IosSecurityScopedBookmark {
                        bookmark_data: bookmark.clone(),
                        display_name: Some("sample.txt".to_string()),
                    },
                    display_name: Some("sample.txt".to_string()),
                }))
            } else {
                Ok(None)
            }
        }

        fn read_bookmark(&self, bookmark_data: &[u8]) -> Result<Vec<u8>, NativeFsError> {
            if bookmark_data.is_empty() {
                return Err(ios_error(
                    NativeFsErrorCode::InvalidInput,
                    "empty bookmark_data",
                ));
            }
            let guard = self.files.lock().unwrap();
            guard.get(bookmark_data).cloned().ok_or_else(|| {
                ios_error(
                    NativeFsErrorCode::Unauthorized,
                    "bookmark not authorized or released",
                )
            })
        }

        fn release_bookmark(&self, bookmark_data: &[u8]) -> Result<(), NativeFsError> {
            if bookmark_data.is_empty() {
                return Err(ios_error(
                    NativeFsErrorCode::InvalidInput,
                    "empty bookmark_data",
                ));
            }
            let mut guard = self.files.lock().unwrap();
            guard.remove(bookmark_data);
            Ok(())
        }
    }

    #[test]
    fn rejects_empty_bookmark_on_read_and_release() {
        let adapter = IosSecurityScopedAdapter;
        let empty = AuthorizedTarget::IosSecurityScopedBookmark {
            bookmark_data: Vec::new(),
            display_name: Some("empty.txt".to_string()),
        };

        let read_err = adapter.read_authorized(&empty).unwrap_err();
        assert_eq!(read_err.code, NativeFsErrorCode::InvalidInput);
        assert_eq!(read_err.platform, IOS_PLATFORM_NAME);

        let release_err = adapter.release_authorized(&empty).unwrap_err();
        assert_eq!(release_err.code, NativeFsErrorCode::InvalidInput);
        assert_eq!(release_err.platform, IOS_PLATFORM_NAME);
    }

    #[test]
    fn rejects_non_ios_target_variant() {
        let adapter = IosSecurityScopedAdapter;
        let desktop_target = AuthorizedTarget::DesktopPath {
            path: PathBuf::from("/tmp/not-ios.txt"),
        };

        let err = adapter.read_authorized(&desktop_target).unwrap_err();
        assert_eq!(err.code, NativeFsErrorCode::InvalidInput);
    }

    #[cfg(not(target_os = "ios"))]
    #[test]
    fn non_ios_host_returns_unsupported_for_valid_bookmark_and_pick() {
        let adapter = IosSecurityScopedAdapter;
        assert_eq!(adapter.platform_name(), "ios-security-scoped");

        let pick_err = adapter.pick_file().unwrap_err();
        assert_eq!(pick_err.code, NativeFsErrorCode::Unsupported);

        let valid = AuthorizedTarget::IosSecurityScopedBookmark {
            bookmark_data: b"mock-minimal-bookmark-bytes".to_vec(),
            display_name: Some("doc.txt".to_string()),
        };
        let read_err = adapter.read_authorized(&valid).unwrap_err();
        assert_eq!(read_err.code, NativeFsErrorCode::Unsupported);

        let release_err = adapter.release_authorized(&valid).unwrap_err();
        assert_eq!(release_err.code, NativeFsErrorCode::Unsupported);
    }

    #[test]
    fn bridge_protocol_validates_and_releases_bookmarks() {
        let bookmark = b"minimal-bookmark-v1".to_vec();
        let bridge = MockIosBridge::new(bookmark.clone(), b"hello-ios".to_vec());

        let selected = bridge.pick_file().unwrap().unwrap();
        let (validated_bytes, name) = validate_bookmark_target(&selected.target).unwrap();
        assert_eq!(validated_bytes, bookmark.as_slice());
        assert_eq!(name, Some("sample.txt"));

        assert_eq!(bridge.read_bookmark(validated_bytes).unwrap(), b"hello-ios");
        bridge.release_bookmark(validated_bytes).unwrap();

        let after_release = bridge.read_bookmark(validated_bytes).unwrap_err();
        assert_eq!(after_release.code, NativeFsErrorCode::Unauthorized);
    }

    #[test]
    fn ios_select_result_serde_and_base64_decode_roundtrip() {
        let raw_bookmark = b"\x00\x01ios-bookmark-\xff";
        let b64 = encode_base64(raw_bookmark);
        let json_str = format!(
            r#"{{"status":"selected","bookmarkBase64":"{}","displayName":"中文📄.txt"}}"#,
            b64
        );
        let parsed: IosSelectResult = serde_json::from_str(&json_str).unwrap();
        assert_eq!(parsed.status, "selected");
        assert_eq!(parsed.bookmark_base64.as_deref(), Some(b64.as_str()));
        assert_eq!(parsed.display_name.as_deref(), Some("中文📄.txt"));

        let selection = decode_select_result(parsed).unwrap().unwrap();
        assert_eq!(selection.display_name.as_deref(), Some("中文📄.txt"));
        assert_eq!(
            selection.target,
            AuthorizedTarget::IosSecurityScopedBookmark {
                bookmark_data: raw_bookmark.to_vec(),
                display_name: Some("中文📄.txt".to_string()),
            }
        );

        let cancelled_json = r#"{"status":"cancelled"}"#;
        let cancelled: IosSelectResult = serde_json::from_str(cancelled_json).unwrap();
        assert_eq!(decode_select_result(cancelled).unwrap(), None);
    }

    #[test]
    fn ios_select_result_rejects_invalid_payloads() {
        let missing_b64 = IosSelectResult {
            status: "selected".to_string(),
            bookmark_base64: None,
            display_name: None,
        };
        assert_eq!(
            decode_select_result(missing_b64).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );

        let bad_b64 = IosSelectResult {
            status: "selected".to_string(),
            bookmark_base64: Some("not!valid!base64!".to_string()),
            display_name: None,
        };
        assert_eq!(
            decode_select_result(bad_b64).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );

        let unknown_status = IosSelectResult {
            status: "pending".to_string(),
            bookmark_base64: None,
            display_name: None,
        };
        assert_eq!(
            decode_select_result(unknown_status).unwrap_err().code,
            NativeFsErrorCode::IoError
        );
    }

    #[test]
    fn ios_bookmark_args_and_read_release_serde_roundtrip() {
        let raw_bookmark = b"bookmark-bytes-42";
        let args = encode_bookmark_args(raw_bookmark).unwrap();
        let serialized = serde_json::to_string(&args).unwrap();
        assert_eq!(
            serialized,
            format!(r#"{{"bookmarkBase64":"{}"}}"#, encode_base64(raw_bookmark))
        );
        assert_eq!(
            encode_bookmark_args(&[]).unwrap_err().code,
            NativeFsErrorCode::InvalidInput
        );

        let content = "你好, iOS 🚀".as_bytes();
        let read_json = format!(
            r#"{{"base64":"{}","utf8Bytes":{},"isStale":false}}"#,
            encode_base64(content),
            content.len()
        );
        let read_res: IosReadResult = serde_json::from_str(&read_json).unwrap();
        assert_eq!(read_res.utf8_bytes, Some(content.len()));
        assert_eq!(read_res.is_stale, Some(false));
        assert_eq!(decode_read_result(read_res).unwrap(), content);

        let mismatch_res = IosReadResult {
            base64: encode_base64(content),
            utf8_bytes: Some(content.len() + 1),
            is_stale: Some(false),
        };
        assert_eq!(
            decode_read_result(mismatch_res).unwrap_err().code,
            NativeFsErrorCode::IoError
        );

        let release_res: IosReleaseResult = serde_json::from_str(r#"{"released":true}"#).unwrap();
        assert!(release_res.released);
    }

    #[test]
    fn maps_swift_plugin_error_prefixes() {
        assert_eq!(
            map_plugin_error_message("PickerUnavailable: no active UIViewController").code,
            NativeFsErrorCode::PickerUnavailable
        );
        assert_eq!(
            map_plugin_error_message("A file picker session is already active").code,
            NativeFsErrorCode::PickerUnavailable
        );
        assert_eq!(
            map_plugin_error_message("Unauthorized: bookmark is not registered").code,
            NativeFsErrorCode::Unauthorized
        );
        assert_eq!(
            map_plugin_error_message("InvalidInput: bookmarkBase64 must not be empty").code,
            NativeFsErrorCode::InvalidInput
        );
        assert_eq!(
            map_plugin_error_message("HandleReleased: already released").code,
            NativeFsErrorCode::HandleReleased
        );
        assert_eq!(
            map_plugin_error_message("IoError: disk read failed").code,
            NativeFsErrorCode::IoError
        );
    }
}
