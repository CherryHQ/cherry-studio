use std::path::PathBuf;

use thiserror::Error;

pub type Result<T> = std::result::Result<T, InstallerError>;

#[derive(Debug, Error)]
pub enum InstallerError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("I/O error: {0}")]
    RawIo(#[from] std::io::Error),

    #[error("JSON serialization/deserialization failed: {0}")]
    Json(#[from] serde_json::Error),

    #[error("invalid manifest: {0}")]
    InvalidManifest(String),

    #[error("manifest Ed25519 signature verification failed: {0}")]
    SignatureInvalid(String),

    #[error("SHA-256 mismatch for {path}: expected {expected}, got {actual}")]
    HashMismatch {
        path: String,
        expected: String,
        actual: String,
    },

    #[error("unsafe relative path rejected: {0}")]
    PathTraversal(String),

    #[error("invalid bundle format: {0}")]
    InvalidBundle(String),

    #[error("HTTP request failed for {url}: {message}")]
    Http { url: String, message: String },

    #[error("corrupt install state: {0}")]
    StateCorrupt(String),

    #[error("no active version installed in {0}")]
    NoActiveVersion(PathBuf),

    #[error("staged version {version} is not ready in {path}")]
    StageNotReady { version: String, path: PathBuf },

    #[error("target files are locked by running processes")]
    ProcessLocked,

    #[error("administrator privileges required for {0}")]
    ElevationRequired(PathBuf),

    #[error("operation cancelled by user")]
    Cancelled,
}

impl InstallerError {
    pub fn io(path: impl Into<PathBuf>, source: std::io::Error) -> Self {
        Self::Io {
            path: path.into(),
            source,
        }
    }
}
