use std::path::{Component, Path, PathBuf};

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};

use crate::error::{InstallerError, Result};

pub const MANIFEST_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    pub offset: u64,
    pub length: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BundleDescriptor {
    pub filename: String,
    pub sha256: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    /// Forward-slash normalized relative path within `versions/<version>/`.
    pub path: String,
    /// Uncompressed file size in bytes.
    pub size: u64,
    /// Lowercase hex SHA-256 of the uncompressed file.
    pub sha256: String,
    /// Compressed zstd frame byte range inside the `.csbundle` archive.
    pub range: ByteRange,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RootBinaryEntry {
    pub size: u64,
    pub sha256: String,
    pub range: ByteRange,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestSignature {
    pub alg: String,
    pub key_id: String,
    pub sig: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub schema_version: u32,
    pub version: String,
    pub arch: String,
    pub channel: String,
    pub bundle: BundleDescriptor,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launcher: Option<RootBinaryEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updater: Option<RootBinaryEntry>,
    pub files: Vec<FileEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<ManifestSignature>,
}

/// Generate a fresh Ed25519 keypair encoded as base64 strings `(private_b64, public_b64)`.
pub fn generate_signing_keypair() -> (String, String) {
    let signing = SigningKey::generate(&mut OsRng);
    let verifying = signing.verifying_key();
    (
        BASE64.encode(signing.to_bytes()),
        BASE64.encode(verifying.to_bytes()),
    )
}

/// Canonical payload bytes signed by Ed25519 (manifest with `signature: None` and sorted file list).
fn canonical_payload(manifest: &ReleaseManifest) -> Result<Vec<u8>> {
    let mut unsigned = manifest.clone();
    unsigned.signature = None;
    unsigned.files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(serde_json::to_vec(&unsigned)?)
}

/// Sign a manifest in place using a base64-encoded 32-byte Ed25519 private key.
pub fn sign_manifest(
    manifest: &mut ReleaseManifest,
    private_key_b64: &str,
    key_id: impl Into<String>,
) -> Result<()> {
    let raw = BASE64
        .decode(private_key_b64.trim())
        .map_err(|e| InstallerError::SignatureInvalid(format!("invalid private key base64: {e}")))?;
    let bytes: [u8; 32] = raw.try_into().map_err(|_| {
        InstallerError::SignatureInvalid("Ed25519 private key must be 32 bytes".into())
    })?;
    let signing_key = SigningKey::from_bytes(&bytes);
    manifest.files.sort_by(|a, b| a.path.cmp(&b.path));
    let payload = canonical_payload(manifest)?;
    let sig = signing_key.sign(&payload);
    manifest.signature = Some(ManifestSignature {
        alg: "ed25519".to_string(),
        key_id: key_id.into(),
        sig: BASE64.encode(sig.to_bytes()),
    });
    Ok(())
}

/// Verify manifest schema, safe relative paths, and Ed25519 signature against a trusted public key.
pub fn verify_manifest(manifest: &ReleaseManifest, public_key_b64: &str) -> Result<()> {
    validate_manifest_structure(manifest)?;

    let sig_meta = manifest
        .signature
        .as_ref()
        .ok_or_else(|| InstallerError::SignatureInvalid("manifest is unsigned".into()))?;
    if sig_meta.alg != "ed25519" {
        return Err(InstallerError::SignatureInvalid(format!(
            "unsupported signature algorithm: {}",
            sig_meta.alg
        )));
    }

    let pub_raw = BASE64
        .decode(public_key_b64.trim())
        .map_err(|e| InstallerError::SignatureInvalid(format!("invalid public key base64: {e}")))?;
    let pub_bytes: [u8; 32] = pub_raw.try_into().map_err(|_| {
        InstallerError::SignatureInvalid("Ed25519 public key must be 32 bytes".into())
    })?;
    let verifying_key = VerifyingKey::from_bytes(&pub_bytes)
        .map_err(|e| InstallerError::SignatureInvalid(format!("invalid public key: {e}")))?;

    let sig_raw = BASE64
        .decode(sig_meta.sig.trim())
        .map_err(|e| InstallerError::SignatureInvalid(format!("invalid signature base64: {e}")))?;
    let sig_bytes: [u8; 64] = sig_raw.try_into().map_err(|_| {
        InstallerError::SignatureInvalid("Ed25519 signature must be 64 bytes".into())
    })?;
    let signature = Signature::from_bytes(&sig_bytes);

    let payload = canonical_payload(manifest)?;
    verifying_key
        .verify(&payload, &signature)
        .map_err(|e| InstallerError::SignatureInvalid(e.to_string()))
}

/// Validate manifest schema fields and every relative path without checking cryptographic signature.
pub fn validate_manifest_structure(manifest: &ReleaseManifest) -> Result<()> {
    if manifest.schema_version != MANIFEST_SCHEMA_VERSION {
        return Err(InstallerError::InvalidManifest(format!(
            "unsupported schemaVersion {}",
            manifest.schema_version
        )));
    }
    if manifest.version.trim().is_empty()
        || manifest.version.contains('/')
        || manifest.version.contains('\\')
        || manifest.version.contains("..")
    {
        return Err(InstallerError::InvalidManifest(format!(
            "invalid version string: {}",
            manifest.version
        )));
    }
    if manifest.files.is_empty() {
        return Err(InstallerError::InvalidManifest(
            "manifest must contain at least one file".into(),
        ));
    }
    for file in &manifest.files {
        sanitize_relative_path(&file.path)?;
    }
    Ok(())
}

/// Convert a manifest forward-slash relative path to a safe `PathBuf`, rejecting any traversal
/// or absolute/drive-prefixed path.
pub fn sanitize_relative_path(raw: &str) -> Result<PathBuf> {
    if raw.is_empty()
        || raw.starts_with('/')
        || raw.starts_with('\\')
        || raw.contains('\\')
        || raw.contains('\0')
        || raw.contains(':')
    {
        return Err(InstallerError::PathTraversal(raw.to_string()));
    }

    let mut clean = PathBuf::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(InstallerError::PathTraversal(raw.to_string()));
        }
        let seg_path = Path::new(segment);
        let mut comps = seg_path.components();
        match (comps.next(), comps.next()) {
            (Some(Component::Normal(_)), None) => clean.push(segment),
            _ => return Err(InstallerError::PathTraversal(raw.to_string())),
        }
    }
    Ok(clean)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest() -> ReleaseManifest {
        ReleaseManifest {
            schema_version: MANIFEST_SCHEMA_VERSION,
            version: "2.3.0".to_string(),
            arch: "x64".to_string(),
            channel: "latest".to_string(),
            bundle: BundleDescriptor {
                filename: "Cherry-Studio-2.3.0-x64-update.csbundle".to_string(),
                sha256: "deadbeef".to_string(),
                size: 1024,
            },
            launcher: None,
            updater: None,
            files: vec![FileEntry {
                path: "resources/app.asar".to_string(),
                size: 512,
                sha256: "cafebabe".to_string(),
                range: ByteRange {
                    offset: 12,
                    length: 256,
                },
            }],
            signature: None,
        }
    }

    #[test]
    fn signs_and_verifies_manifest_and_detects_tampering() {
        let (priv_key, pub_key) = generate_signing_keypair();
        let mut manifest = sample_manifest();
        sign_manifest(&mut manifest, &priv_key, "test-key").unwrap();
        verify_manifest(&manifest, &pub_key).unwrap();

        let mut tampered = manifest.clone();
        tampered.files[0].sha256 = "00000000".to_string();
        assert!(matches!(
            verify_manifest(&tampered, &pub_key),
            Err(InstallerError::SignatureInvalid(_))
        ));
    }

    #[test]
    fn rejects_path_traversal_and_windows_drive_paths() {
        for bad in [
            "",
            "/etc/passwd",
            "../evil.dll",
            "resources/../../evil.dll",
            "C:/Windows/System32/cmd.exe",
            "resources\\app.asar",
            "a//b",
            ".",
        ] {
            assert!(
                matches!(
                    sanitize_relative_path(bad),
                    Err(InstallerError::PathTraversal(_))
                ),
                "expected rejection for {bad}"
            );
        }
        assert_eq!(
            sanitize_relative_path("resources/app.asar").unwrap(),
            PathBuf::from("resources").join("app.asar")
        );
    }
}
