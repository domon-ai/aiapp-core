mod platform_fs;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, State};
use uuid::Uuid;

use platform_fs::{active_adapter, authorize_desktop_file, pick_file_desktop_interactive, AuthorizedTarget};

const FILE_REF_PREFIX: &str = "aiapp-file-ref://";

/// In-process registry mapping opaque `aiapp-file-ref://<token>` handles to authorized targets.
#[derive(Default)]
pub struct ScopedFileRegistry {
    entries: Mutex<HashMap<String, AuthorizedTarget>>,
}

impl ScopedFileRegistry {
    pub fn mint(&self, target: AuthorizedTarget) -> Result<String, String> {
        let token = Uuid::new_v4().to_string();
        let handle = format!("{FILE_REF_PREFIX}{token}");
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| "scoped file registry lock poisoned".to_string())?;
        guard.insert(handle.clone(), target);
        Ok(handle)
    }

    pub fn resolve(&self, file_ref: &str) -> Result<AuthorizedTarget, String> {
        if !file_ref.starts_with(FILE_REF_PREFIX) {
            return Err(format!(
                "unauthorized: arbitrary file paths are forbidden (expected {FILE_REF_PREFIX}<token>)"
            ));
        }
        let guard = self
            .entries
            .lock()
            .map_err(|_| "scoped file registry lock poisoned".to_string())?;
        guard
            .get(file_ref)
            .cloned()
            .ok_or_else(|| "unauthorized: unknown or ungranted file handle".to_string())
    }
}

#[derive(Default)]
pub struct AppState {
    pub registry: ScopedFileRegistry,
}

/// Select a file and mint an opaque `aiapp-file-ref://<token>` handle.
/// Returns `Ok(None)` on user cancellation without reading or granting access.
#[tauri::command]
fn select_test_file(
    state: State<'_, AppState>,
    test_path: Option<String>,
    cancel: Option<bool>,
) -> Result<Option<String>, String> {
    if cancel == Some(true)
        || std::env::var("AIAPP_TAURI_SELECT_CANCEL").as_deref() == Ok("1")
    {
        return Ok(None);
    }

    let chosen: Option<PathBuf> = if let Some(explicit) = test_path.filter(|s| !s.is_empty()) {
        Some(PathBuf::from(explicit))
    } else if let Ok(env_path) = std::env::var("AIAPP_TAURI_TEST_FILE") {
        if env_path.is_empty() {
            None
        } else {
            Some(PathBuf::from(env_path))
        }
    } else {
        pick_file_desktop_interactive()?
    };

    match chosen {
        None => Ok(None),
        Some(path) => {
            let target = authorize_desktop_file(&path)?;
            let handle = state.registry.mint(target)?;
            Ok(Some(handle))
        }
    }
}

/// Read an authorized file strictly via its opaque `aiapp-file-ref://<token>` handle.
/// Rejects arbitrary filesystem paths and ungranted handles.
#[tauri::command]
fn read_scoped_file(state: State<'_, AppState>, file_ref: String) -> Result<String, String> {
    let target = state.registry.resolve(&file_ref)?;
    let adapter = active_adapter();
    adapter.read_authorized(&target)
}

/// Record automated E2E verification output to `AIAPP_TAURI_REPORT_PATH` and optionally exit.
#[tauri::command]
fn report_verification_result(app: AppHandle, report: Value) -> Result<(), String> {
    if let Ok(report_path) = std::env::var("AIAPP_TAURI_REPORT_PATH") {
        if !report_path.is_empty() {
            let serialized = serde_json::to_string_pretty(&report)
                .map_err(|e| format!("failed to serialize verification report: {e}"))?;
            std::fs::write(&report_path, serialized)
                .map_err(|e| format!("failed to write verification report: {e}"))?;
        }
    }

    let should_exit = std::env::var("AIAPP_TAURI_AUTO_EXIT").as_deref() == Ok("1")
        || report
            .get("autoExit")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
    if should_exit {
        app.exit(0);
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .invoke_handler(tauri::generate_handler![
            select_test_file,
            read_scoped_file,
            report_verification_result
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
