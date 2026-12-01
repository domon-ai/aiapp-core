use std::fmt;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

/// Machine-readable error codes for native scoped file authorization and access.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeFsErrorCode {
    Unsupported,
    Cancelled,
    PickerUnavailable,
    Unauthorized,
    HandleReleased,
    ScopeMismatch,
    InvalidInput,
    IoError,
}

/// Structured error returned by native file adapters, registry, and Tauri commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeFsError {
    pub code: NativeFsErrorCode,
    pub platform: String,
    pub message: String,
}

impl NativeFsError {
    pub fn new(
        code: NativeFsErrorCode,
        platform: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code,
            platform: platform.into(),
            message: message.into(),
        }
    }
}

impl fmt::Display for NativeFsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "[{:?}:{}] {}", self.code, self.platform, self.message)
    }
}

impl std::error::Error for NativeFsError {}

/// Platform-specific authorized file target stored inside the in-process registry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthorizedTarget {
    DesktopPath {
        path: PathBuf,
    },
    #[allow(dead_code)]
    AndroidSafUri {
        uri: String,
        display_name: Option<String>,
    },
    #[allow(dead_code)]
    IosSecurityScopedBookmark {
        bookmark_data: Vec<u8>,
        display_name: Option<String>,
    },
}

impl AuthorizedTarget {
    /// Extract a human-readable display name (filename only, never full path) when available.
    pub fn display_name(&self) -> Option<String> {
        match self {
            AuthorizedTarget::DesktopPath { path } => path
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.to_string()),
            AuthorizedTarget::AndroidSafUri { display_name, .. } => display_name.clone(),
            AuthorizedTarget::IosSecurityScopedBookmark { display_name, .. } => {
                display_name.clone()
            }
        }
    }
}

/// Result of an interactive native file selection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NativeFileSelection {
    pub target: AuthorizedTarget,
    pub display_name: Option<String>,
}

/// Cross-platform file access adapter interface.
/// Desktop uses canonicalized `std::fs` paths; Android uses SAF `content://` URIs;
/// iOS uses security-scoped bookmarks (`startAccessingSecurityScopedResource`).
pub trait PlatformFsAdapter: Send + Sync {
    fn platform_name(&self) -> &'static str;
    fn pick_file(&self) -> Result<Option<NativeFileSelection>, NativeFsError>;
    fn read_authorized(&self, target: &AuthorizedTarget) -> Result<Vec<u8>, NativeFsError>;
    fn release_authorized(&self, target: &AuthorizedTarget) -> Result<(), NativeFsError>;
}
