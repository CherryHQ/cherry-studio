use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::bundle::{
    BundleSource, DEFAULT_MAX_COALESCED_CHUNK, DEFAULT_RANGE_COALESCE_GAP, coalesce_ranges,
    decompress_and_verify,
};
use crate::error::{InstallerError, Result};
use crate::manifest::{FileEntry, ReleaseManifest, sanitize_relative_path, verify_manifest};
use crate::state::{InstallState, atomic_replace};
use crate::ui_contract::{ProgressEvent, ProgressPhase, UiHost};
use crate::{MANIFEST_COPY_NAME, READY_MARKER_NAME, STAGING_DIR_NAME, VERSIONS_DIR_NAME, sha256_file};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedFileFingerprint {
    pub size: u64,
    pub modified_ns: u128,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReadyMarker {
    pub version: String,
    pub manifest_sha256: String,
    pub file_count: usize,
    #[serde(default)]
    pub downloaded_paths: Vec<String>,
    #[serde(default)]
    pub file_fingerprints: BTreeMap<String, StagedFileFingerprint>,
}

pub(crate) fn file_fingerprint(path: &Path) -> Option<StagedFileFingerprint> {
    let meta = fs::metadata(path).ok()?;
    let modified_ns = meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(StagedFileFingerprint {
        size: meta.len(),
        modified_ns,
    })
}

fn is_critical_entrypoint(rel_path: &str) -> bool {
    let lower = rel_path.replace('\\', "/").to_ascii_lowercase();
    lower == "cherry studio.exe" || lower == "resources/app.asar"
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageReport {
    pub version: String,
    pub staging_dir: PathBuf,
    pub reused_files: usize,
    pub reused_bytes: u64,
    pub downloaded_files: usize,
    pub downloaded_bytes: u64,
}

pub fn staging_version_dir(install_root: &Path, version: &str) -> PathBuf {
    install_root.join(STAGING_DIR_NAME).join(version)
}

pub fn installed_version_dir(install_root: &Path, version: &str) -> PathBuf {
    install_root.join(VERSIONS_DIR_NAME).join(version)
}

/// Hard-link `src` to `dst` on the same volume (NTFS `CreateHardLinkW` / POSIX `link`),
/// falling back transparently to verified file copy on cross-volume or non-hardlink filesystems.
pub(crate) fn link_or_copy(src: &Path, dst: &Path) -> Result<()> {
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    if dst.exists() {
        let _ = fs::remove_file(dst);
    }
    match fs::hard_link(src, dst) {
        Ok(()) => Ok(()),
        Err(_) => {
            fs::copy(src, dst).map_err(|e| InstallerError::io(dst, e))?;
            Ok(())
        }
    }
}

/// Stage a target version into `<install_root>/staging/<version>/` while the app is still running.
///
/// 1. Verifies the manifest's Ed25519 signature against `trusted_public_key_b64`.
/// 2. Reuses unchanged files from the active installed version via zero-copy hard links.
/// 3. Coalesces missing file ranges into single-range requests from `bundle_source`, decompresses
///    zstd frames, verifies every file's SHA-256, and writes `.ready` + `.manifest.json`.
pub fn stage_version(
    install_root: &Path,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
) -> Result<StageReport> {
    stage_version_with_progress_range(
        install_root,
        manifest,
        trusted_public_key_b64,
        bundle_source,
        ui,
        0.0,
        1.0,
    )
}

/// Same as [`stage_version`], mapping progress monotonically into `[start_frac, end_frac]` so
/// multi-step callers (`perform_fresh_install`, `migrate_nsis_install`) never jump backwards.
pub fn stage_version_with_progress_range(
    install_root: &Path,
    manifest: &ReleaseManifest,
    trusted_public_key_b64: &str,
    bundle_source: &dyn BundleSource,
    ui: &dyn UiHost,
    start_frac: f32,
    end_frac: f32,
) -> Result<StageReport> {
    verify_manifest(manifest, trusted_public_key_b64)?;

    let span = (end_frac - start_frac).max(0.0);
    let map_frac = |t: f32| (start_frac + t.clamp(0.0, 1.0) * span).clamp(0.0, 1.0);

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Preparing,
        fraction: Some(map_frac(0.0)),
        message: format!("Preparing Cherry Studio {}", manifest.version),
        detail: None,
        transferred_bytes: Some(0),
        total_bytes: None,
    });

    let stage_dir = staging_version_dir(install_root, &manifest.version);
    if stage_dir.exists() {
        fs::remove_dir_all(&stage_dir).map_err(|e| InstallerError::io(&stage_dir, e))?;
    }
    fs::create_dir_all(&stage_dir).map_err(|e| InstallerError::io(&stage_dir, e))?;

    let active_dir = InstallState::load(install_root)
        .ok()
        .map(|s| installed_version_dir(install_root, &s.active_version))
        .filter(|p| p.is_dir());

    let mut reused_files: usize = 0;
    let mut reused_bytes: u64 = 0;
    let mut missing: Vec<&FileEntry> = Vec::new();
    let mut downloaded_paths: Vec<String> = Vec::new();
    let mut file_fingerprints: BTreeMap<String, StagedFileFingerprint> = BTreeMap::new();
    let total_files = manifest.files.len().max(1);
    let mut last_emit = Instant::now()
        .checked_sub(Duration::from_millis(100))
        .unwrap_or_else(Instant::now);
    let mut last_pct: i32 = -1;

    for (idx, entry) in manifest.files.iter().enumerate() {
        let rel = sanitize_relative_path(&entry.path)?;
        let dst = stage_dir.join(&rel);
        if let Some(ref current_dir) = active_dir {
            let candidate = current_dir.join(&rel);
            if candidate.is_file()
                && fs::metadata(&candidate).map(|m| m.len()).ok() == Some(entry.size)
                && sha256_file(&candidate).ok().as_deref() == Some(entry.sha256.as_str())
            {
                link_or_copy(&candidate, &dst)?;
                if let Some(fp) = file_fingerprint(&dst) {
                    file_fingerprints.insert(entry.path.clone(), fp);
                }
                reused_files += 1;
                reused_bytes += entry.size;
                let frac = map_frac(((idx + 1) as f32 / total_files as f32) * 0.12);
                let pct = (frac * 100.0).round() as i32;
                if pct != last_pct && last_emit.elapsed() >= Duration::from_millis(40) {
                    last_pct = pct;
                    last_emit = Instant::now();
                    ui.on_progress(ProgressEvent {
                        phase: ProgressPhase::Preparing,
                        fraction: Some(frac),
                        message: format!("Preparing Cherry Studio {}", manifest.version),
                        detail: None,
                        transferred_bytes: Some(0),
                        total_bytes: None,
                    });
                }
                continue;
            }
        }
        missing.push(entry);
    }

    let total_download_bytes: u64 = missing.iter().map(|e| e.range.length).sum();
    let total_uncompressed_bytes: u64 = missing.iter().map(|e| e.size.max(1)).sum();
    let mut downloaded_bytes: u64 = 0;
    let mut written_bytes: u64 = 0;
    let mut downloaded_files: usize = 0;

    let ranges: Vec<_> = missing.iter().map(|e| e.range.clone()).collect();
    let coalesced = coalesce_ranges(
        &ranges,
        DEFAULT_RANGE_COALESCE_GAP,
        DEFAULT_MAX_COALESCED_CHUNK,
    );

    let reuse_base = if reused_files > 0 { 0.12 } else { 0.0 };
    let extract_span = 0.96 - reuse_base;

    for chunk in coalesced {
        let chunk_end = chunk.offset + chunk.length;
        let pre_frac = map_frac(
            reuse_base
                + if total_uncompressed_bytes > 0 {
                    (written_bytes as f32 / total_uncompressed_bytes as f32) * extract_span
                } else {
                    extract_span
                },
        );
        ui.on_progress(ProgressEvent {
            phase: ProgressPhase::Downloading,
            fraction: Some(pre_frac),
            message: format!("Downloading update {}...", manifest.version),
            detail: Some(format!(
                "{:.1} / {:.1} MB",
                downloaded_bytes as f64 / (1024.0 * 1024.0),
                total_download_bytes as f64 / (1024.0 * 1024.0)
            )),
            transferred_bytes: Some(downloaded_bytes),
            total_bytes: Some(total_download_bytes),
        });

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
            let dst = stage_dir.join(&rel);
            if let Some(parent) = dst.parent() {
                fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
            }
            let tmp = dst.with_extension(format!("tmp.{}", std::process::id()));
            {
                let mut f = File::create(&tmp).map_err(|e| InstallerError::io(&tmp, e))?;
                f.write_all(&raw).map_err(|e| InstallerError::io(&tmp, e))?;
            }
            atomic_replace(&tmp, &dst)?;
            if let Some(fp) = file_fingerprint(&dst) {
                file_fingerprints.insert(entry.path.clone(), fp);
            }
            downloaded_paths.push(entry.path.clone());
            downloaded_files += 1;
            downloaded_bytes += entry.range.length;
            written_bytes += entry.size.max(1);

            let file_frac = map_frac(
                reuse_base
                    + if total_uncompressed_bytes > 0 {
                        (written_bytes as f32 / total_uncompressed_bytes as f32) * extract_span
                    } else {
                        extract_span
                    },
            );
            let pct = (file_frac * 100.0).round() as i32;
            let is_last = downloaded_files == missing.len();
            if is_last || (pct != last_pct && last_emit.elapsed() >= Duration::from_millis(40)) {
                last_pct = pct;
                last_emit = Instant::now();
                ui.on_progress(ProgressEvent {
                    phase: ProgressPhase::Staging,
                    fraction: Some(file_frac),
                    message: format!("Writing Cherry Studio {}...", manifest.version),
                    detail: None,
                    transferred_bytes: Some(downloaded_bytes),
                    total_bytes: Some(total_download_bytes),
                });
            }
        }
    }

    // Write verified manifest copy + `.ready` marker atomically.
    let manifest_bytes = serde_json::to_vec_pretty(manifest)?;
    let manifest_sha256 = crate::sha256_bytes(&manifest_bytes);
    let manifest_copy_path = stage_dir.join(MANIFEST_COPY_NAME);
    fs::write(&manifest_copy_path, &manifest_bytes)
        .map_err(|e| InstallerError::io(&manifest_copy_path, e))?;

    let marker = ReadyMarker {
        version: manifest.version.clone(),
        manifest_sha256,
        file_count: manifest.files.len(),
        downloaded_paths,
        file_fingerprints,
    };
    let marker_path = stage_dir.join(READY_MARKER_NAME);
    let marker_tmp = stage_dir.join(format!("{READY_MARKER_NAME}.tmp.{}", std::process::id()));
    fs::write(&marker_tmp, serde_json::to_vec_pretty(&marker)?)
        .map_err(|e| InstallerError::io(&marker_tmp, e))?;
    atomic_replace(&marker_tmp, &marker_path)?;

    ui.on_progress(ProgressEvent {
        phase: ProgressPhase::Staging,
        fraction: Some(map_frac(1.0)),
        message: format!("Version {} ready to install", manifest.version),
        detail: Some(format!(
            "Reused {reused_files} unchanged files, fetched {downloaded_files} updated files"
        )),
        transferred_bytes: Some(downloaded_bytes),
        total_bytes: Some(total_download_bytes),
    });

    Ok(StageReport {
        version: manifest.version.clone(),
        staging_dir: stage_dir,
        reused_files,
        reused_bytes,
        downloaded_files,
        downloaded_bytes,
    })
}

/// Verify that every file listed in `manifest` exists inside `dir` with matching SHA-256.
/// Uses bounded parallel worker threads on multi-file releases to keep apply verification fast.
pub fn verify_directory_against_manifest(dir: &Path, manifest: &ReleaseManifest) -> Result<()> {
    verify_directory_against_manifest_with_progress(dir, manifest, |_, _| {})
}

pub fn verify_directory_against_manifest_with_progress<F>(
    dir: &Path,
    manifest: &ReleaseManifest,
    on_progress: F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    let files = &manifest.files;
    let total = files.len().max(1);
    if files.len() < 16 {
        for (idx, entry) in files.iter().enumerate() {
            verify_single_file(dir, entry)?;
            on_progress(idx + 1, total);
        }
        return Ok(());
    }

    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8);
    let chunk_size = files.len().div_ceil(threads);
    let first_err: std::sync::Mutex<Option<InstallerError>> = std::sync::Mutex::new(None);
    let cancelled = AtomicBool::new(false);
    let verified_count = AtomicUsize::new(0);

    std::thread::scope(|s| {
        for chunk in files.chunks(chunk_size) {
            let err_ref = &first_err;
            let cancel_ref = &cancelled;
            let count_ref = &verified_count;
            let cb = &on_progress;
            s.spawn(move || {
                for entry in chunk {
                    if cancel_ref.load(Ordering::Relaxed) {
                        return;
                    }
                    if let Err(err) = verify_single_file(dir, entry) {
                        cancel_ref.store(true, Ordering::Relaxed);
                        if let Ok(mut guard) = err_ref.lock()
                            && guard.is_none()
                        {
                            *guard = Some(err);
                        }
                        return;
                    }
                    let done = count_ref.fetch_add(1, Ordering::Relaxed) + 1;
                    cb(done, total);
                }
            });
        }
    });

    if let Some(err) = first_err.into_inner().ok().flatten() {
        return Err(err);
    }
    Ok(())
}

/// Fast post-quit verification for `apply_staged_version`: verifies `.ready` manifest digest,
/// checks every file's `(size, mtime)` fingerprint against what `stage_version` verified, and
/// full-SHA256 verifies critical entrypoints, newly downloaded files, and any file whose
/// fingerprint changed. Falls back to full parallel SHA-256 verification if `.ready` lacks
/// fingerprints or disagrees with `manifest`.
pub fn verify_staged_directory_fast<F>(
    stage_dir: &Path,
    manifest: &ReleaseManifest,
    on_progress: F,
) -> Result<()>
where
    F: Fn(usize, usize) + Sync,
{
    let marker_path = stage_dir.join(READY_MARKER_NAME);
    let expected_manifest_sha = crate::sha256_bytes(&serde_json::to_vec_pretty(manifest)?);
    let marker: Option<ReadyMarker> = fs::read_to_string(&marker_path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());

    let Some(marker) = marker.filter(|m| {
        m.version == manifest.version
            && m.file_count == manifest.files.len()
            && m.manifest_sha256 == expected_manifest_sha
            && m.file_fingerprints.len() == manifest.files.len()
    }) else {
        return verify_directory_against_manifest_with_progress(stage_dir, manifest, on_progress);
    };

    let changed_set: HashSet<&str> = marker.downloaded_paths.iter().map(String::as_str).collect();
    let total = manifest.files.len().max(1);
    let mut to_hash: Vec<&FileEntry> = Vec::new();

    for (idx, entry) in manifest.files.iter().enumerate() {
        let rel = sanitize_relative_path(&entry.path)?;
        let file = stage_dir.join(rel);
        let actual_fp = file_fingerprint(&file).ok_or_else(|| {
            InstallerError::io(
                &file,
                std::io::Error::new(std::io::ErrorKind::NotFound, "staged file missing"),
            )
        })?;
        let recorded_fp = marker.file_fingerprints.get(&entry.path);
        let fp_matches = recorded_fp == Some(&actual_fp) && actual_fp.size == entry.size;
        if !fp_matches || is_critical_entrypoint(&entry.path) || changed_set.contains(entry.path.as_str())
        {
            to_hash.push(entry);
        } else {
            on_progress(idx + 1, total);
        }
    }

    for (idx, entry) in to_hash.iter().enumerate() {
        verify_single_file(stage_dir, entry)?;
        on_progress(total - to_hash.len() + idx + 1, total);
    }
    Ok(())
}

fn verify_single_file(dir: &Path, entry: &FileEntry) -> Result<()> {
    let rel = sanitize_relative_path(&entry.path)?;
    let file = dir.join(rel);
    let actual = sha256_file(&file).map_err(|e| InstallerError::io(&file, e))?;
    if actual != entry.sha256 {
        return Err(InstallerError::HashMismatch {
            path: entry.path.clone(),
            expected: entry.sha256.clone(),
            actual,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use tempfile::tempdir;

    use super::*;
    use crate::bundle::{LocalBundleSource, pack_directory};
    use crate::manifest::{generate_signing_keypair, sign_manifest};
    use crate::state::InstallScope;
    use crate::ui_contract::HeadlessUiHost;

    struct CountingSource {
        inner: LocalBundleSource,
        reads: AtomicUsize,
    }

    impl BundleSource for CountingSource {
        fn read_range(&self, offset: u64, length: u64) -> Result<Vec<u8>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.inner.read_range(offset, length)
        }
    }

    #[test]
    fn incremental_staging_reuses_unchanged_files_and_fetches_only_changed_ranges() {
        let dir = tempdir().unwrap();
        let install_root = dir.path().join("install");
        let (priv_key, pub_key) = generate_signing_keypair();
        let ui = HeadlessUiHost {
            quiet: true,
            ..Default::default()
        };

        // Seed installed v1 (2.3.0) with a large unchanged Electron runtime + v1 app.asar.
        let v1_dir = installed_version_dir(&install_root, "2.3.0");
        fs::create_dir_all(v1_dir.join("resources")).unwrap();
        let electron_blob = vec![0x42u8; 256 * 1024];
        fs::write(v1_dir.join("Cherry Studio.exe"), &electron_blob).unwrap();
        fs::write(v1_dir.join("ffmpeg.dll"), b"unchanged-ffmpeg-dll").unwrap();
        fs::write(v1_dir.join("resources/app.asar"), b"asar-v1").unwrap();
        InstallState::new_initial("2.3.0", "latest", "x64", InstallScope::PerUser)
            .save_atomic(&install_root)
            .unwrap();

        // Build v2 (2.3.1) where only resources/app.asar changed.
        let v2_src = dir.path().join("v2-unpacked");
        fs::create_dir_all(v2_src.join("resources")).unwrap();
        fs::write(v2_src.join("Cherry Studio.exe"), &electron_blob).unwrap();
        fs::write(v2_src.join("ffmpeg.dll"), b"unchanged-ffmpeg-dll").unwrap();
        fs::write(v2_src.join("resources/app.asar"), b"asar-v2-updated").unwrap();

        let bundle_path = dir.path().join("v2.csbundle");
        let mut manifest =
            pack_directory(&v2_src, &bundle_path, "2.3.1", "x64", "latest", None, None, 3).unwrap();
        sign_manifest(&mut manifest, &priv_key, "k1").unwrap();

        let source = CountingSource {
            inner: LocalBundleSource::open(&bundle_path).unwrap(),
            reads: AtomicUsize::new(0),
        };

        let report = stage_version(&install_root, &manifest, &pub_key, &source, &ui).unwrap();
        assert_eq!(report.reused_files, 2);
        assert_eq!(report.downloaded_files, 1);
        assert_eq!(source.reads.load(Ordering::SeqCst), 1);
        verify_directory_against_manifest(&report.staging_dir, &manifest).unwrap();
        verify_staged_directory_fast(&report.staging_dir, &manifest, |_, _| {}).unwrap();
        assert!(report.staging_dir.join(READY_MARKER_NAME).is_file());

        // Modifying a reused file after staging (even with identical length) must fail with HashMismatch.
        std::thread::sleep(Duration::from_millis(15));
        fs::write(report.staging_dir.join("ffmpeg.dll"), b"tampered-ffmpeg-dll!").unwrap();
        let err = verify_staged_directory_fast(&report.staging_dir, &manifest, |_, _| {})
            .expect_err("tampering with staged file must be caught");
        assert!(matches!(err, InstallerError::HashMismatch { .. }));
    }
}
