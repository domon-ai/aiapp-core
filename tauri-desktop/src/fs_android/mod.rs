use std::sync::{Arc, OnceLock, RwLock};

use crate::platform_fs::{
    AuthorizedTarget, NativeFileSelection, NativeFsError, NativeFsErrorCode, PlatformFsAdapter,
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
            if let Some(ref sel) = selection {
                match &sel.target {
                    AuthorizedTarget::AndroidSafUri { uri, .. } => validate_saf_uri(uri)?,
                    _ => {
                        return Err(NativeFsError::new(
                            NativeFsErrorCode::InvalidInput,
                            PLATFORM_NAME,
                            "android SAF bridge returned non-Android target",
                        ))
                    }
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
            bridge.read_scoped_uri(uri)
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
            bridge.release_scoped_uri(uri)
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
}
