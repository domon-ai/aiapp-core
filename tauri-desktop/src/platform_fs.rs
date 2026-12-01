use std::path::{Path, PathBuf};

/// Platform-specific authorized file target stored inside the in-process registry.
#[derive(Debug, Clone)]
pub enum AuthorizedTarget {
    DesktopPath(PathBuf),
    #[allow(dead_code)]
    AndroidSafUri(String),
    #[allow(dead_code)]
    IosSecurityScopedBookmark {
        path: PathBuf,
        bookmark_data: Vec<u8>,
    },
}

/// Cross-platform file access adapter interface.
/// Desktop uses canonicalized `std::fs` paths; Android uses SAF `content://` URIs;
/// iOS uses security-scoped bookmarks (`startAccessingSecurityScopedResource`).
pub trait PlatformFsAdapter {
    fn platform_name(&self) -> &'static str;
    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<String, String>;
}

/// Desktop (Linux / macOS / Windows) file adapter.
#[derive(Debug, Default)]
pub struct DesktopFsAdapter;

impl PlatformFsAdapter for DesktopFsAdapter {
    fn platform_name(&self) -> &'static str {
        "desktop"
    }

    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<String, String> {
        match target {
            AuthorizedTarget::DesktopPath(path) => {
                std::fs::read_to_string(path).map_err(|e| format!("desktop read failed: {e}"))
            }
            _ => Err("unsupported target variant on desktop".to_string()),
        }
    }
}

/// Android Storage Access Framework (SAF) adapter interface (`content://` URIs).
#[derive(Debug, Default)]
pub struct AndroidSafAdapter;

impl PlatformFsAdapter for AndroidSafAdapter {
    fn platform_name(&self) -> &'static str {
        "android-saf"
    }

    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<String, String> {
        match target {
            AuthorizedTarget::AndroidSafUri(uri) => {
                if !uri.starts_with("content://") {
                    return Err("android-saf: expected content:// URI".to_string());
                }
                Err("android-saf: ContentResolver.openInputStream bridge must be invoked on Android".to_string())
            }
            _ => Err("unsupported target variant on android-saf".to_string()),
        }
    }
}

/// iOS Security-Scoped Bookmark adapter interface.
#[derive(Debug, Default)]
pub struct IosSecurityScopedAdapter;

impl PlatformFsAdapter for IosSecurityScopedAdapter {
    fn platform_name(&self) -> &'static str {
        "ios-security-scoped"
    }

    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<String, String> {
        match target {
            AuthorizedTarget::IosSecurityScopedBookmark { path, bookmark_data } => {
                if bookmark_data.is_empty() {
                    return Err("ios-security-scoped: empty bookmark data".to_string());
                }
                let _ = path;
                Err("ios-security-scoped: NSURL.startAccessingSecurityScopedResource bridge must be invoked on iOS".to_string())
            }
            _ => Err("unsupported target variant on ios-security-scoped".to_string()),
        }
    }
}

/// Returns the active platform adapter for the current compile target.
pub fn active_adapter() -> Box<dyn PlatformFsAdapter> {
    #[cfg(target_os = "android")]
    {
        Box::new(AndroidSafAdapter)
    }
    #[cfg(target_os = "ios")]
    {
        Box::new(IosSecurityScopedAdapter)
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        Box::new(DesktopFsAdapter)
    }
}

/// Canonicalize a user-selected desktop file path, verifying it exists and is a regular file.
pub fn authorize_desktop_file(raw_path: &Path) -> Result<AuthorizedTarget, String> {
    let canonical = std::fs::canonicalize(raw_path)
        .map_err(|e| format!("failed to canonicalize selected path: {e}"))?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("failed to stat selected path: {e}"))?;
    if !meta.is_file() {
        return Err("selected path is not a regular file".to_string());
    }
    Ok(AuthorizedTarget::DesktopPath(canonical))
}

/// Invoke the desktop native file picker (zenity/kdialog) when no explicit test path is provided.
/// Returns `Ok(None)` when the user cancels the dialog.
pub fn pick_file_desktop_interactive() -> Result<Option<PathBuf>, String> {
    if let Ok(output) = std::process::Command::new("zenity")
        .arg("--file-selection")
        .arg("--title=Select File")
        .output()
    {
        if !output.status.success() {
            return Ok(None);
        }
        let selected = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if selected.is_empty() {
            return Ok(None);
        }
        return Ok(Some(PathBuf::from(selected)));
    }
    Ok(None)
}
