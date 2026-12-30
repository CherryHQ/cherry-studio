use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use crate::bundle::{
    BundleSource, DEFAULT_MAX_COALESCED_CHUNK, DEFAULT_RANGE_COALESCE_GAP, coalesce_ranges,
    decompress_and_verify,
};
use crate::error::{InstallerError, Result};
use crate::manifest::{FileEntry, ReleaseManifest, sanitize_relative_path, verify_manifest};
use crate::staging::{
    ReadyMarker, StagedFileFingerprint, file_fingerprint, link_or_copy,
    verify_staged_directory_fast,
};
use crate::state::atomic_replace;
use crate::win_shell::is_directory_writable;
use crate::{READY_MARKER_NAME, sha256_bytes, sha256_file};

pub const PORTABLE_RUNTIME_DIR_NAME: &str = ".cherry-studio-runtime";
const EXTRACTING_PREFIX: &str = ".extracting-";
const STALE_EXTRACT_SECS: u64 = 600;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableRuntimeReport {
    pub runtime_dir: PathBuf,
    pub cache_hit: bool,
    pub reused_files: usize,
    pub extracted_files: usize,
}

/// Resolve the persistent runtime cache root for a Rust Portable executable.
///
/// Prefers `<portable_dir>/.cherry-studio-runtime` when writable so the portable folder is
/// completely self-contained, never purged by Windows `%TEMP%` Storage Sense / Disk Cleanup,
/// and keeps a stable executable path for Windows Firewall. Falls back to
/// `%LOCALAPPDATA%\Cherry Studio Portable\runtime` (still outside `%TEMP%`) when running
/// from read-only media.
pub fn resolve_portable_runtime_root(portable_dir: &Path) -> PathBuf {
    if is_directory_writable(portable_dir) {
        return portable_dir.join(PORTABLE_RUNTIME_DIR_NAME);
    }
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA")
        && !local_app_data.trim().is_empty()
    {
        return PathBuf::from(local_app_data)
            .join("Cherry Studio Portable")
            .join("runtime");
    }
    if let Ok(home) = std::env::var("HOME")
        && !home.trim().is_empty()
    {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("cherry-studio-portable")
            .join("runtime");
    }
    std::env::temp_dir()
        .join("cherry-studio-portable")
        .join("runtime")
}

/// Deterministic content-addressed cache subdirectory name (`<version>-<bundle_sha256_12>`).
/// Same portable release always resolves to the exact same path across launches.
pub fn portable_cache_dir_name(manifest: &ReleaseManifest) -> String {
    let safe_ver: String = manifest
        .version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let short_hash = &manifest.bundle.sha256[..manifest.bundle.sha256.len().min(12)];
    format!("{safe_ver}-{short_hash}")
}

fn manifest_digest(manifest: &ReleaseManifest) -> Result<String> {
    let canonical = serde_json::to_vec(manifest)?;
    Ok(sha256_bytes(&canonical))
}

fn is_valid_cached_runtime(target_dir: &Path, manifest: &ReleaseManifest) -> bool {
    let ready_path = target_dir.join(READY_MARKER_NAME);
    let Ok(raw) = fs::read_to_string(&ready_path) else {
        return false;
    };
    let Ok(marker) = serde_json::from_str::<ReadyMarker>(&raw) else {
        return false;
    };
    let Ok(expected_digest) = manifest_digest(manifest) else {
        return false;
    };
    if marker.version != manifest.version
        || marker.manifest_sha256 != expected_digest
        || marker.file_count != manifest.files.len()
    {
        return false;
    }
    verify_staged_directory_fast(target_dir, manifest, |_, _| {}).is_ok()
}

fn collect_sibling_runtime_dirs(runtime_root: &Path, skip_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(runtime_root) else {
        return Vec::new();
    };
    let mut dirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() || path == skip_dir {
            continue;
        }
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        dirs.push(path);
    }
    dirs
}

/// Opportunistically remove older portable runtime versions (and abandoned `.extracting-*`
/// scratch folders) without failing if another portable instance is currently running.
fn prune_stale_portable_runtimes(runtime_root: &Path, keep_dir: &Path) {
    let Ok(entries) = fs::read_dir(runtime_root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path == keep_dir || !path.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with(EXTRACTING_PREFIX) {
            let is_stale = fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| SystemTime::now().duration_since(t).ok())
                .is_some_and(|age| age > Duration::from_secs(STALE_EXTRACT_SECS));
            if is_stale {
                let _ = fs::remove_dir_all(&path);
            }
            continue;
        }
        // Best-effort removal: locked sibling runtimes from concurrent portable versions stay intact.
        let _ = fs::remove_dir_all(&path);
    }
}

/// Verify and prepare a persistent, content-addressed portable runtime directory from an
/// embedded `.csbundle`.
///
/// - **Warm launch**: verifies `.ready` + critical entrypoints + `(size, mtime)` fingerprints
///   in milliseconds and reuses the existing extracted directory directly.
/// - **Cold / upgrade launch**: hardlinks unchanged files from any sibling portable runtime
///   under `runtime_root`, extracts and SHA-256-verifies remaining files into an atomic scratch
///   directory, promotes it to `<version>-<hash12>`, and prunes unlocked stale versions.
pub fn prepare_portable_runtime(
    runtime_root: &Path,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
) -> Result<PortableRuntimeReport> {
    verify_manifest(manifest, trusted_public_key_b64)?;

    let target_dir = runtime_root.join(portable_cache_dir_name(manifest));
    if is_valid_cached_runtime(&target_dir, manifest) {
        prune_stale_portable_runtimes(runtime_root, &target_dir);
        return Ok(PortableRuntimeReport {
            runtime_dir: target_dir,
            cache_hit: true,
            reused_files: manifest.files.len(),
            extracted_files: 0,
        });
    }

    fs::create_dir_all(runtime_root).map_err(|e| InstallerError::io(runtime_root, e))?;

    let mut donor_dirs = collect_sibling_runtime_dirs(runtime_root, &target_dir);
    if target_dir.is_dir() {
        donor_dirs.push(target_dir.clone());
    }

    let extract_dir = runtime_root.join(format!("{EXTRACTING_PREFIX}{}", std::process::id()));
    if extract_dir.exists() {
        let _ = fs::remove_dir_all(&extract_dir);
    }
    fs::create_dir_all(&extract_dir).map_err(|e| InstallerError::io(&extract_dir, e))?;

    let mut reused_files: usize = 0;
    let mut extracted_files: usize = 0;
    let mut missing: Vec<&FileEntry> = Vec::new();
    let mut file_fingerprints: BTreeMap<String, StagedFileFingerprint> = BTreeMap::new();

    for entry in &manifest.files {
        let rel = sanitize_relative_path(&entry.path)?;
        let dst = extract_dir.join(&rel);
        let mut reused = false;
        for donor in &donor_dirs {
            let candidate = donor.join(&rel);
            if candidate.is_file()
                && fs::metadata(&candidate).map(|m| m.len()).ok() == Some(entry.size)
                && sha256_file(&candidate).ok().as_deref() == Some(entry.sha256.as_str())
            {
                link_or_copy(&candidate, &dst)?;
                if let Some(fp) = file_fingerprint(&dst) {
                    file_fingerprints.insert(entry.path.clone(), fp);
                }
                reused_files += 1;
                reused = true;
                break;
            }
        }
        if !reused {
            missing.push(entry);
        }
    }

    let ranges: Vec<_> = missing.iter().map(|e| e.range.clone()).collect();
    let coalesced = coalesce_ranges(
        &ranges,
        DEFAULT_RANGE_COALESCE_GAP,
        DEFAULT_MAX_COALESCED_CHUNK,
    );

    for chunk in coalesced {
        let chunk_end = chunk.offset + chunk.length;
        let chunk_bytes = bundle_source.read_range(chunk.offset, chunk.length)?;
        for entry in missing
            .iter()
            .filter(|e| e.range.offset >= chunk.offset && e.range.offset + e.range.length <= chunk_end)
        {
            let local_start = (entry.range.offset - chunk.offset) as usize;
            let local_end = local_start + entry.range.length as usize;
            let compressed_slice = &chunk_bytes[local_start..local_end];
            let raw = decompress_and_verify(compressed_slice, &entry.sha256, &entry.path)?;

            let rel = sanitize_relative_path(&entry.path)?;
            let dst = extract_dir.join(&rel);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
            }
            let mut file = File::create(&dst).map_err(|e| InstallerError::io(&dst, e))?;
            file.write_all(&raw)
                .map_err(|e| InstallerError::io(&dst, e))?;
            drop(file);
            if let Some(fp) = file_fingerprint(&dst) {
                file_fingerprints.insert(entry.path.clone(), fp);
            }
            extracted_files += 1;
        }
    }

    let marker = ReadyMarker {
        version: manifest.version.clone(),
        manifest_sha256: manifest_digest(manifest)?,
        file_count: manifest.files.len(),
        downloaded_paths: Vec::new(),
        file_fingerprints,
    };
    let ready_tmp = extract_dir.join(format!("{READY_MARKER_NAME}.tmp"));
    fs::write(&ready_tmp, serde_json::to_vec_pretty(&marker)?)
        .map_err(|e| InstallerError::io(&ready_tmp, e))?;
    atomic_replace(&ready_tmp, &extract_dir.join(READY_MARKER_NAME))?;

    // Promote scratch dir -> content-addressed target dir; tolerate concurrent double-click race.
    if target_dir.exists() {
        if is_valid_cached_runtime(&target_dir, manifest) {
            let _ = fs::remove_dir_all(&extract_dir);
            prune_stale_portable_runtimes(runtime_root, &target_dir);
            return Ok(PortableRuntimeReport {
                runtime_dir: target_dir,
                cache_hit: true,
                reused_files: manifest.files.len(),
                extracted_files: 0,
            });
        }
        let stale_aside =
            runtime_root.join(format!("{EXTRACTING_PREFIX}stale-{}", std::process::id()));
        let _ = fs::remove_dir_all(&stale_aside);
        if fs::remove_dir_all(&target_dir).is_err() {
            let _ = fs::rename(&target_dir, &stale_aside);
        }
    }

    if let Err(err) = fs::rename(&extract_dir, &target_dir) {
        if is_valid_cached_runtime(&target_dir, manifest) {
            let _ = fs::remove_dir_all(&extract_dir);
        } else {
            let _ = fs::remove_dir_all(&extract_dir);
            return Err(InstallerError::io(&target_dir, err));
        }
    }

    prune_stale_portable_runtimes(runtime_root, &target_dir);

    Ok(PortableRuntimeReport {
        runtime_dir: target_dir,
        cache_hit: false,
        reused_files,
        extracted_files,
    })
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::bundle::{LocalBundleSource, pack_directory};
    use crate::manifest::{generate_signing_keypair, sign_manifest};

    #[test]
    fn portable_runtime_caches_across_launches_self_heals_and_reuses_unchanged_files_on_upgrade() {
        let dir = tempdir().unwrap();
        let portable_dir = dir.path().join("PortableDrive");
        fs::create_dir_all(&portable_dir).unwrap();
        let runtime_root = resolve_portable_runtime_root(&portable_dir);
        assert_eq!(runtime_root, portable_dir.join(PORTABLE_RUNTIME_DIR_NAME));

        let (priv_key, pub_key) = generate_signing_keypair();
        let src_v1 = dir.path().join("src-v1");
        fs::create_dir_all(src_v1.join("resources")).unwrap();
        fs::write(src_v1.join("Cherry Studio.exe"), b"electron-v1").unwrap();
        fs::write(src_v1.join("ffmpeg.dll"), b"shared-ffmpeg-runtime").unwrap();
        fs::write(src_v1.join("resources/app.asar"), b"asar-v1").unwrap();

        let bundle_v1 = dir.path().join("v1.csbundle");
        let mut m1 =
            pack_directory(&src_v1, &bundle_v1, "2.3.0", "x64", "latest", None, None, 3).unwrap();
        sign_manifest(&mut m1, &priv_key, "k1").unwrap();
        let source_v1 = LocalBundleSource::open(&bundle_v1).unwrap();

        // 1. Cold launch extracts all files into stable content-addressed cache directory.
        let r1 = prepare_portable_runtime(&runtime_root, &m1, &pub_key, &source_v1).unwrap();
        assert!(!r1.cache_hit);
        assert_eq!(r1.extracted_files, 3);
        assert!(r1.runtime_dir.join("Cherry Studio.exe").is_file());

        // 2. Warm launch reuses the exact same directory without re-extracting.
        let r2 = prepare_portable_runtime(&runtime_root, &m1, &pub_key, &source_v1).unwrap();
        assert!(r2.cache_hit);
        assert_eq!(r2.runtime_dir, r1.runtime_dir);
        assert_eq!(r2.extracted_files, 0);

        // 3. Corrupting or deleting a cached file triggers automatic self-healing re-extraction.
        fs::remove_file(r2.runtime_dir.join("resources/app.asar")).unwrap();
        let r3 = prepare_portable_runtime(&runtime_root, &m1, &pub_key, &source_v1).unwrap();
        assert!(!r3.cache_hit);
        assert_eq!(r3.reused_files, 2);
        assert_eq!(r3.extracted_files, 1);
        assert_eq!(
            fs::read(r3.runtime_dir.join("resources/app.asar")).unwrap(),
            b"asar-v1"
        );

        // 4. Upgrading to v2 reuses unchanged ffmpeg.dll from v1 and prunes stale v1 directory.
        let src_v2 = dir.path().join("src-v2");
        fs::create_dir_all(src_v2.join("resources")).unwrap();
        fs::write(src_v2.join("Cherry Studio.exe"), b"electron-v2").unwrap();
        fs::write(src_v2.join("ffmpeg.dll"), b"shared-ffmpeg-runtime").unwrap();
        fs::write(src_v2.join("resources/app.asar"), b"asar-v2").unwrap();

        let bundle_v2 = dir.path().join("v2.csbundle");
        let mut m2 =
            pack_directory(&src_v2, &bundle_v2, "2.3.1", "x64", "latest", None, None, 3).unwrap();
        sign_manifest(&mut m2, &priv_key, "k1").unwrap();
        let source_v2 = LocalBundleSource::open(&bundle_v2).unwrap();

        let r4 = prepare_portable_runtime(&runtime_root, &m2, &pub_key, &source_v2).unwrap();
        assert!(!r4.cache_hit);
        assert_eq!(r4.reused_files, 1);
        assert_eq!(r4.extracted_files, 2);
        assert!(!r1.runtime_dir.exists(), "stale v1 portable runtime must be pruned");
        assert!(r4.runtime_dir.join("Cherry Studio.exe").is_file());
    }
}
