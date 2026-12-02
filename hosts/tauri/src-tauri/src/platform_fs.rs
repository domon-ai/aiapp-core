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

const BASE64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Encode raw bytes as standard RFC 4648 Base64 (with `=` padding).
pub fn encode_base64(input: &[u8]) -> String {
    if input.is_empty() {
        return String::new();
    }

    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        out.push(BASE64_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(BASE64_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(BASE64_ALPHABET[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(BASE64_ALPHABET[(b2 & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn decode_base64_char(byte: u8) -> Result<u8, String> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' => Ok(62),
        b'/' => Ok(63),
        _ => Err(format!("invalid base64 byte: 0x{byte:02x}")),
    }
}

/// Decode standard RFC 4648 Base64 (with `=` padding) into raw bytes.
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Ok(Vec::new());
    }
    if bytes.len() % 4 != 0 {
        return Err(format!(
            "invalid base64 length {}: must be a multiple of 4",
            bytes.len()
        ));
    }

    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    let total_chunks = bytes.len() / 4;

    for (chunk_idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = chunk_idx + 1 == total_chunks;
        let pad_count = chunk.iter().filter(|&&b| b == b'=').count();

        if pad_count > 0 && !is_last {
            return Err("invalid base64: padding '=' only allowed in final quartet".to_string());
        }
        if pad_count > 2 {
            return Err("invalid base64: too many '=' padding characters".to_string());
        }
        if pad_count == 1 && chunk[3] != b'=' {
            return Err("invalid base64: misplaced '=' padding".to_string());
        }
        if pad_count == 2 && (chunk[2] != b'=' || chunk[3] != b'=') {
            return Err("invalid base64: misplaced '==' padding".to_string());
        }

        let v0 = decode_base64_char(chunk[0])?;
        let v1 = decode_base64_char(chunk[1])?;
        out.push((v0 << 2) | (v1 >> 4));

        if chunk[2] != b'=' {
            let v2 = decode_base64_char(chunk[2])?;
            out.push((v1 << 4) | (v2 >> 2));
            if chunk[3] != b'=' {
                let v3 = decode_base64_char(chunk[3])?;
                out.push((v2 << 6) | v3);
            }
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_rfc4648_vectors() {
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
            assert_eq!(encode_base64(raw), *expected);
            assert_eq!(decode_base64(expected).unwrap(), *raw);
        }
    }

    #[test]
    fn base64_binary_and_utf8_roundtrip() {
        let binary: Vec<u8> = (0u8..=255).collect();
        let encoded = encode_base64(&binary);
        assert_eq!(decode_base64(&encoded).unwrap(), binary);

        let utf8 = "你好世界🚀🔒".as_bytes();
        let encoded_utf8 = encode_base64(utf8);
        assert_eq!(decode_base64(&encoded_utf8).unwrap(), utf8);
    }

    #[test]
    fn base64_rejects_invalid_inputs() {
        assert!(decode_base64("abc").is_err());
        assert!(decode_base64("ab$d").is_err());
        assert!(decode_base64("a=cd").is_err());
        assert!(decode_base64("=bcd").is_err());
        assert!(decode_base64("a===").is_err());
        assert!(decode_base64("====").is_err());
        assert!(decode_base64("Zg==Zg==").is_err());
    }
}
