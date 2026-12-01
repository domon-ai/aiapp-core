use std::sync::{Arc, OnceLock};

use crate::platform_fs::{
    AuthorizedTarget, NativeFileSelection, NativeFsError, NativeFsErrorCode, PlatformFsAdapter,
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
            self.bridge()?.pick_file()
        }
        #[cfg(not(target_os = "ios"))]
        {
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
            self.bridge()?.read_bookmark(bookmark_data)
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = bookmark_data;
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
            self.bridge()?.release_bookmark(bookmark_data)
        }
        #[cfg(not(target_os = "ios"))]
        {
            let _ = bookmark_data;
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
}
