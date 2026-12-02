use std::collections::HashMap;
use std::sync::Mutex;

use uuid::Uuid;

use crate::platform_fs::{AuthorizedTarget, NativeFsError, NativeFsErrorCode};

pub const FILE_REF_PREFIX: &str = "aiapp-file-ref://";
const REGISTRY_PLATFORM: &str = "registry";

#[derive(Debug, Clone)]
pub struct GrantEntry {
    pub window_label: String,
    pub app_scope: String,
    pub target: AuthorizedTarget,
    pub released: bool,
}

/// In-process registry mapping opaque `aiapp-file-ref://<uuid>` handles to scoped authorized targets.
#[derive(Default)]
pub struct ScopedFileRegistry {
    entries: Mutex<HashMap<String, GrantEntry>>,
}

impl ScopedFileRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Mint a new opaque handle bound to `(window_label, app_scope)`.
    pub fn mint(
        &self,
        window_label: &str,
        app_scope: &str,
        target: AuthorizedTarget,
    ) -> Result<String, NativeFsError> {
        if window_label.trim().is_empty() || app_scope.trim().is_empty() {
            return Err(NativeFsError::new(
                NativeFsErrorCode::InvalidInput,
                REGISTRY_PLATFORM,
                "window_label and app_scope must be non-empty",
            ));
        }
        let token = Uuid::new_v4().to_string();
        let handle = format!("{FILE_REF_PREFIX}{token}");
        let mut guard = self.entries.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                "scoped file registry lock poisoned",
            )
        })?;
        guard.insert(
            handle.clone(),
            GrantEntry {
                window_label: window_label.to_string(),
                app_scope: app_scope.to_string(),
                target,
                released: false,
            },
        );
        Ok(handle)
    }

    /// Resolve an opaque handle for `(window_label, app_scope)`.
    pub fn resolve(
        &self,
        window_label: &str,
        app_scope: &str,
        file_ref: &str,
    ) -> Result<AuthorizedTarget, NativeFsError> {
        if !file_ref.starts_with(FILE_REF_PREFIX) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                format!("arbitrary file paths are forbidden (expected {FILE_REF_PREFIX}<uuid>)"),
            ));
        }
        let guard = self.entries.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                "scoped file registry lock poisoned",
            )
        })?;
        let entry = guard.get(file_ref).ok_or_else(|| {
            NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                "unknown or ungranted file handle",
            )
        })?;
        if entry.window_label != window_label || entry.app_scope != app_scope {
            return Err(NativeFsError::new(
                NativeFsErrorCode::ScopeMismatch,
                REGISTRY_PLATFORM,
                "file handle belongs to a different window or app scope",
            ));
        }
        if entry.released {
            return Err(NativeFsError::new(
                NativeFsErrorCode::HandleReleased,
                REGISTRY_PLATFORM,
                "file handle has already been released",
            ));
        }
        Ok(entry.target.clone())
    }

    /// Release a single opaque handle for `(window_label, app_scope)`, returning its target
    /// so the caller can release any underlying platform authorization.
    pub fn release(
        &self,
        window_label: &str,
        app_scope: &str,
        file_ref: &str,
    ) -> Result<AuthorizedTarget, NativeFsError> {
        if !file_ref.starts_with(FILE_REF_PREFIX) {
            return Err(NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                format!("arbitrary file paths are forbidden (expected {FILE_REF_PREFIX}<uuid>)"),
            ));
        }
        let mut guard = self.entries.lock().map_err(|_| {
            NativeFsError::new(
                NativeFsErrorCode::IoError,
                REGISTRY_PLATFORM,
                "scoped file registry lock poisoned",
            )
        })?;
        let entry = guard.get_mut(file_ref).ok_or_else(|| {
            NativeFsError::new(
                NativeFsErrorCode::Unauthorized,
                REGISTRY_PLATFORM,
                "unknown or ungranted file handle",
            )
        })?;
        if entry.window_label != window_label || entry.app_scope != app_scope {
            return Err(NativeFsError::new(
                NativeFsErrorCode::ScopeMismatch,
                REGISTRY_PLATFORM,
                "file handle belongs to a different window or app scope",
            ));
        }
        if entry.released {
            return Err(NativeFsError::new(
                NativeFsErrorCode::HandleReleased,
                REGISTRY_PLATFORM,
                "file handle has already been released",
            ));
        }
        entry.released = true;
        Ok(entry.target.clone())
    }

    /// Release all active handles bound to `window_label` (e.g. on `WindowEvent::Destroyed`).
    pub fn release_window(&self, window_label: &str) -> Vec<AuthorizedTarget> {
        let mut released_targets = Vec::new();
        if let Ok(mut guard) = self.entries.lock() {
            for entry in guard.values_mut() {
                if entry.window_label == window_label && !entry.released {
                    entry.released = true;
                    released_targets.push(entry.target.clone());
                }
            }
        }
        released_targets
    }

    /// Return the number of currently active (non-released) handles.
    pub fn active_count(&self) -> usize {
        self.entries
            .lock()
            .map(|guard| guard.values().filter(|e| !e.released).count())
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn sample_target(name: &str) -> AuthorizedTarget {
        AuthorizedTarget::DesktopPath {
            path: PathBuf::from(format!("/tmp/{name}")),
        }
    }

    #[test]
    fn mint_and_resolve_succeeds_for_matching_scope() {
        let reg = ScopedFileRegistry::new();
        let target = sample_target("a.txt");
        let handle = reg.mint("main", "device-file-reader", target.clone()).unwrap();
        assert!(handle.starts_with(FILE_REF_PREFIX));
        assert_eq!(reg.active_count(), 1);

        let resolved = reg.resolve("main", "device-file-reader", &handle).unwrap();
        assert_eq!(resolved, target);
    }

    #[test]
    fn rejects_non_prefix_path_with_unauthorized() {
        let reg = ScopedFileRegistry::new();
        let err = reg
            .resolve("main", "device-file-reader", "/etc/hostname")
            .unwrap_err();
        assert_eq!(err.code, NativeFsErrorCode::Unauthorized);

        let rel_err = reg
            .release("main", "device-file-reader", "/etc/hostname")
            .unwrap_err();
        assert_eq!(rel_err.code, NativeFsErrorCode::Unauthorized);
    }

    #[test]
    fn rejects_unknown_handle_with_unauthorized() {
        let reg = ScopedFileRegistry::new();
        let unknown = format!("{FILE_REF_PREFIX}00000000-0000-0000-0000-000000000000");
        let err = reg
            .resolve("main", "device-file-reader", &unknown)
            .unwrap_err();
        assert_eq!(err.code, NativeFsErrorCode::Unauthorized);
    }

    #[test]
    fn rejects_cross_window_and_cross_app_with_scope_mismatch() {
        let reg = ScopedFileRegistry::new();
        let handle = reg
            .mint("main", "device-file-reader", sample_target("b.txt"))
            .unwrap();

        let win_err = reg
            .resolve("secondary", "device-file-reader", &handle)
            .unwrap_err();
        assert_eq!(win_err.code, NativeFsErrorCode::ScopeMismatch);

        let app_err = reg
            .resolve("main", "other-app", &handle)
            .unwrap_err();
        assert_eq!(app_err.code, NativeFsErrorCode::ScopeMismatch);

        let rel_win_err = reg
            .release("secondary", "device-file-reader", &handle)
            .unwrap_err();
        assert_eq!(rel_win_err.code, NativeFsErrorCode::ScopeMismatch);
    }

    #[test]
    fn release_marks_handle_released_and_rejects_reuse() {
        let reg = ScopedFileRegistry::new();
        let target = sample_target("c.txt");
        let handle = reg.mint("main", "device-file-reader", target.clone()).unwrap();
        assert_eq!(reg.active_count(), 1);

        let released_target = reg.release("main", "device-file-reader", &handle).unwrap();
        assert_eq!(released_target, target);
        assert_eq!(reg.active_count(), 0);

        let reread_err = reg
            .resolve("main", "device-file-reader", &handle)
            .unwrap_err();
        assert_eq!(reread_err.code, NativeFsErrorCode::HandleReleased);

        let double_rel_err = reg
            .release("main", "device-file-reader", &handle)
            .unwrap_err();
        assert_eq!(double_rel_err.code, NativeFsErrorCode::HandleReleased);
    }

    #[test]
    fn release_window_cleans_only_target_window_handles() {
        let reg = ScopedFileRegistry::new();
        let h1 = reg
            .mint("win-1", "device-file-reader", sample_target("1.txt"))
            .unwrap();
        let h2 = reg
            .mint("win-1", "device-file-reader", sample_target("2.txt"))
            .unwrap();
        let h3 = reg
            .mint("win-2", "device-file-reader", sample_target("3.txt"))
            .unwrap();
        assert_eq!(reg.active_count(), 3);

        let released = reg.release_window("win-1");
        assert_eq!(released.len(), 2);
        assert_eq!(reg.active_count(), 1);

        assert_eq!(
            reg.resolve("win-1", "device-file-reader", &h1)
                .unwrap_err()
                .code,
            NativeFsErrorCode::HandleReleased
        );
        assert_eq!(
            reg.resolve("win-1", "device-file-reader", &h2)
                .unwrap_err()
                .code,
            NativeFsErrorCode::HandleReleased
        );
        assert!(reg.resolve("win-2", "device-file-reader", &h3).is_ok());
    }
}
