use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use walkdir::WalkDir;

use crate::error::{InstallerError, Result};
use crate::manifest::{
    BundleDescriptor, ByteRange, FileEntry, MANIFEST_SCHEMA_VERSION, ReleaseManifest,
    RootBinaryEntry, sanitize_relative_path,
};
use crate::{sha256_bytes, sha256_file};

pub const BUNDLE_MAGIC: &[u8; 8] = b"CSBUNDLE";
pub const BUNDLE_FORMAT_VERSION: u32 = 1;
pub const BUNDLE_HEADER_LEN: u64 = 12;

/// Fixed 24-byte trailer appended to `cherry-setup.exe` for offline full installers:
/// `[bundle_offset: u64 LE][manifest_offset: u64 LE][magic: "CSSETUP1"]`.
pub const OFFLINE_TRAILER_MAGIC: &[u8; 8] = b"CSSETUP1";
pub const OFFLINE_TRAILER_LEN: u64 = 24;

/// Maximum gap between two needed byte ranges to coalesce into one single-range HTTP GET.
pub const DEFAULT_RANGE_COALESCE_GAP: u64 = 64 * 1024;
/// Maximum size of a single coalesced HTTP range request (16 MiB).
pub const DEFAULT_MAX_COALESCED_CHUNK: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoalescedRange {
    pub offset: u64,
    pub length: u64,
}

/// Coalesce sorted/unsorted byte ranges with small gaps into fewer single-range HTTP requests.
/// Single-range GETs are compatible with GitHub Releases and GitCode Releases (`useMultipleRangeRequest: false`).
pub fn coalesce_ranges(
    ranges: &[ByteRange],
    max_gap: u64,
    max_chunk_size: u64,
) -> Vec<CoalescedRange> {
    if ranges.is_empty() {
        return Vec::new();
    }
    let mut sorted: Vec<ByteRange> = ranges.to_vec();
    sorted.sort_by_key(|r| (r.offset, r.length));

    let mut merged: Vec<CoalescedRange> = Vec::new();
    for r in sorted {
        if r.length == 0 {
            continue;
        }
        if let Some(last) = merged.last_mut() {
            let last_end = last.offset + last.length;
            let new_end = (r.offset + r.length).max(last_end);
            let gap = r.offset.saturating_sub(last_end);
            if gap <= max_gap && new_end - last.offset <= max_chunk_size {
                last.length = new_end - last.offset;
                continue;
            }
        }
        merged.push(CoalescedRange {
            offset: r.offset,
            length: r.length,
        });
    }
    merged
}

/// Pack a directory (`win-unpacked`), plus optional root `launcher` and `updater` binaries,
/// into an Indexed Zstd `.csbundle` file and return an unsigned `ReleaseManifest`.
pub fn pack_directory(
    source_dir: &Path,
    bundle_out_path: &Path,
    version: impl Into<String>,
    arch: impl Into<String>,
    channel: impl Into<String>,
    launcher_path: Option<&Path>,
    updater_path: Option<&Path>,
    zstd_level: i32,
) -> Result<ReleaseManifest> {
    if let Some(parent) = bundle_out_path.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    let mut out = File::create(bundle_out_path).map_err(|e| InstallerError::io(bundle_out_path, e))?;
    out.write_all(BUNDLE_MAGIC)?;
    out.write_all(&BUNDLE_FORMAT_VERSION.to_le_bytes())?;
    let mut cursor: u64 = BUNDLE_HEADER_LEN;

    let write_entry = |file_path: &Path,
                       out: &mut File,
                       cursor: &mut u64|
     -> Result<(u64, String, ByteRange)> {
        let raw = fs::read(file_path).map_err(|e| InstallerError::io(file_path, e))?;
        let digest = sha256_bytes(&raw);
        let compressed = zstd::bulk::compress(&raw, zstd_level)?;
        let offset = *cursor;
        let length = compressed.len() as u64;
        out.write_all(&compressed)?;
        *cursor += length;
        Ok((raw.len() as u64, digest, ByteRange { offset, length }))
    };

    let launcher = match launcher_path {
        Some(p) => {
            let (size, sha256, range) = write_entry(p, &mut out, &mut cursor)?;
            Some(RootBinaryEntry {
                size,
                sha256,
                range,
            })
        }
        None => None,
    };

    let updater = match updater_path {
        Some(p) => {
            let (size, sha256, range) = write_entry(p, &mut out, &mut cursor)?;
            Some(RootBinaryEntry {
                size,
                sha256,
                range,
            })
        }
        None => None,
    };

    // Collect files deterministically by forward-slash relative path.
    let mut rel_files: BTreeMap<String, PathBuf> = BTreeMap::new();
    for entry in WalkDir::new(source_dir).follow_links(false) {
        let entry = entry.map_err(|e| InstallerError::RawIo(io::Error::other(e.to_string())))?;
        if !entry.file_type().is_file() {
            continue;
        }
        let rel = entry
            .path()
            .strip_prefix(source_dir)
            .map_err(|e| InstallerError::InvalidBundle(e.to_string()))?;
        let normalized = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join("/");
        sanitize_relative_path(&normalized)?;
        rel_files.insert(normalized, entry.path().to_path_buf());
    }

    let mut files = Vec::with_capacity(rel_files.len());
    for (rel_path, abs_path) in rel_files {
        let (size, sha256, range) = write_entry(&abs_path, &mut out, &mut cursor)?;
        files.push(FileEntry {
            path: rel_path,
            size,
            sha256,
            range,
        });
    }

    out.flush()?;
    drop(out);

    let bundle_sha256 =
        sha256_file(bundle_out_path).map_err(|e| InstallerError::io(bundle_out_path, e))?;
    let filename = bundle_out_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("update.csbundle")
        .to_string();

    Ok(ReleaseManifest {
        schema_version: MANIFEST_SCHEMA_VERSION,
        version: version.into(),
        arch: arch.into(),
        channel: channel.into(),
        bundle: BundleDescriptor {
            filename,
            sha256: bundle_sha256,
            size: cursor,
        },
        launcher,
        updater,
        files,
        signature: None,
    })
}

/// Source abstraction for reading compressed byte ranges from a `.csbundle` (local file,
/// embedded offline setup trailer, or HTTP single-range server).
pub trait BundleSource {
    fn read_range(&self, offset: u64, length: u64) -> Result<Vec<u8>>;
}

/// Reads from a standalone `.csbundle` file (or a sub-slice embedded inside an offline setup.exe).
pub struct LocalBundleSource {
    path: PathBuf,
    base_offset: u64,
    total_size: u64,
}

impl LocalBundleSource {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let meta = fs::metadata(&path).map_err(|e| InstallerError::io(&path, e))?;
        let mut f = File::open(&path).map_err(|e| InstallerError::io(&path, e))?;
        verify_bundle_header(&mut f, 0)?;
        Ok(Self {
            path,
            base_offset: 0,
            total_size: meta.len(),
        })
    }

    pub fn open_slice(path: impl Into<PathBuf>, base_offset: u64, total_size: u64) -> Result<Self> {
        let path = path.into();
        let mut f = File::open(&path).map_err(|e| InstallerError::io(&path, e))?;
        verify_bundle_header(&mut f, base_offset)?;
        Ok(Self {
            path,
            base_offset,
            total_size,
        })
    }
}

impl BundleSource for LocalBundleSource {
    fn read_range(&self, offset: u64, length: u64) -> Result<Vec<u8>> {
        if offset.saturating_add(length) > self.total_size {
            return Err(InstallerError::InvalidBundle(format!(
                "range [{offset}, +{length}) exceeds bundle size {}",
                self.total_size
            )));
        }
        let mut f = File::open(&self.path).map_err(|e| InstallerError::io(&self.path, e))?;
        f.seek(SeekFrom::Start(self.base_offset + offset))?;
        let mut buf = vec![0u8; length as usize];
        f.read_exact(&mut buf)?;
        Ok(buf)
    }
}

/// Reads ranges from a remote `.csbundle` URL using single-range `Range: bytes=start-end` GETs.
pub struct HttpBundleSource {
    url: String,
    user_agent: String,
}

impl HttpBundleSource {
    pub fn new(url: impl Into<String>, user_agent: impl Into<String>) -> Self {
        Self {
            url: url.into(),
            user_agent: user_agent.into(),
        }
    }
}

impl BundleSource for HttpBundleSource {
    fn read_range(&self, offset: u64, length: u64) -> Result<Vec<u8>> {
        if length == 0 {
            return Ok(Vec::new());
        }
        let end = offset + length - 1;
        let range_header = format!("bytes={offset}-{end}");
        let resp = ureq::get(&self.url)
            .set("User-Agent", &self.user_agent)
            .set("Range", &range_header)
            .call()
            .map_err(|e| InstallerError::Http {
                url: self.url.clone(),
                message: e.to_string(),
            })?;

        let status = resp.status();
        let mut reader = resp.into_reader();
        if status == 206 {
            let mut buf = Vec::with_capacity(length as usize);
            reader.take(length).read_to_end(&mut buf)?;
            if buf.len() as u64 != length {
                return Err(InstallerError::Http {
                    url: self.url.clone(),
                    message: format!("expected {length} bytes in 206 response, got {}", buf.len()),
                });
            }
            Ok(buf)
        } else if status == 200 {
            // Mirror ignored Range header: fall back gracefully by slicing the full stream.
            let mut all = Vec::new();
            reader.read_to_end(&mut all)?;
            let start = offset as usize;
            let stop = (offset + length) as usize;
            if stop > all.len() {
                return Err(InstallerError::Http {
                    url: self.url.clone(),
                    message: format!(
                        "200 fallback body too short ({} bytes) for range [{offset}, +{length})",
                        all.len()
                    ),
                });
            }
            Ok(all[start..stop].to_vec())
        } else {
            Err(InstallerError::Http {
                url: self.url.clone(),
                message: format!("unexpected HTTP status {status}"),
            })
        }
    }
}

fn verify_bundle_header(file: &mut File, base_offset: u64) -> Result<()> {
    file.seek(SeekFrom::Start(base_offset))?;
    let mut header = [0u8; 12];
    file.read_exact(&mut header)
        .map_err(|e| InstallerError::InvalidBundle(format!("truncated header: {e}")))?;
    if &header[0..8] != BUNDLE_MAGIC {
        return Err(InstallerError::InvalidBundle(
            "missing CSBUNDLE magic header".into(),
        ));
    }
    let version = u32::from_le_bytes(header[8..12].try_into().unwrap());
    if version != BUNDLE_FORMAT_VERSION {
        return Err(InstallerError::InvalidBundle(format!(
            "unsupported bundle version {version}"
        )));
    }
    Ok(())
}

/// Decompress a single zstd frame and verify its uncompressed SHA-256 digest.
pub fn decompress_and_verify(
    compressed: &[u8],
    expected_sha256: &str,
    logical_path: &str,
) -> Result<Vec<u8>> {
    let raw = zstd::stream::decode_all(compressed)
        .map_err(|e| InstallerError::InvalidBundle(format!("zstd decode {logical_path}: {e}")))?;
    let actual = sha256_bytes(&raw);
    if actual != expected_sha256 {
        return Err(InstallerError::HashMismatch {
            path: logical_path.to_string(),
            expected: expected_sha256.to_string(),
            actual,
        });
    }
    Ok(raw)
}

/// Build an offline `cherry-setup.exe` by concatenating `[setup_stub][bundle][manifest_json][trailer]`.
pub fn assemble_offline_setup(
    setup_stub_path: &Path,
    bundle_path: &Path,
    manifest: &ReleaseManifest,
    output_path: &Path,
) -> Result<()> {
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    let mut out = File::create(output_path).map_err(|e| InstallerError::io(output_path, e))?;

    let mut stub = File::open(setup_stub_path).map_err(|e| InstallerError::io(setup_stub_path, e))?;
    let bundle_offset = io::copy(&mut stub, &mut out)?;

    let mut bundle = File::open(bundle_path).map_err(|e| InstallerError::io(bundle_path, e))?;
    let bundle_len = io::copy(&mut bundle, &mut out)?;
    let manifest_offset = bundle_offset + bundle_len;

    let manifest_bytes = serde_json::to_vec(manifest)?;
    out.write_all(&manifest_bytes)?;
    out.write_all(&bundle_offset.to_le_bytes())?;
    out.write_all(&manifest_offset.to_le_bytes())?;
    out.write_all(OFFLINE_TRAILER_MAGIC)?;
    out.flush()?;
    Ok(())
}

pub struct EmbeddedOfflinePayload {
    pub manifest: ReleaseManifest,
    pub bundle: LocalBundleSource,
}

/// Inspect an executable for an appended offline `.csbundle` + `manifest.json` trailer.
/// Returns `Ok(None)` for a thin online installer without an embedded payload.
pub fn open_embedded_payload(exe_path: &Path) -> Result<Option<EmbeddedOfflinePayload>> {
    let meta = fs::metadata(exe_path).map_err(|e| InstallerError::io(exe_path, e))?;
    if meta.len() < OFFLINE_TRAILER_LEN {
        return Ok(None);
    }
    let mut f = File::open(exe_path).map_err(|e| InstallerError::io(exe_path, e))?;
    f.seek(SeekFrom::End(-(OFFLINE_TRAILER_LEN as i64)))?;
    let mut trailer = [0u8; 24];
    f.read_exact(&mut trailer)?;
    if &trailer[16..24] != OFFLINE_TRAILER_MAGIC {
        return Ok(None);
    }

    let bundle_offset = u64::from_le_bytes(trailer[0..8].try_into().unwrap());
    let manifest_offset = u64::from_le_bytes(trailer[8..16].try_into().unwrap());
    let trailer_start = meta.len() - OFFLINE_TRAILER_LEN;
    if bundle_offset >= manifest_offset || manifest_offset >= trailer_start {
        return Err(InstallerError::InvalidBundle(
            "corrupt offline setup trailer offsets".into(),
        ));
    }

    let manifest_len = (trailer_start - manifest_offset) as usize;
    f.seek(SeekFrom::Start(manifest_offset))?;
    let mut manifest_bytes = vec![0u8; manifest_len];
    f.read_exact(&mut manifest_bytes)?;
    let manifest: ReleaseManifest = serde_json::from_slice(&manifest_bytes)?;
    let bundle = LocalBundleSource::open_slice(
        exe_path,
        bundle_offset,
        manifest_offset - bundle_offset,
    )?;
    Ok(Some(EmbeddedOfflinePayload { manifest, bundle }))
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::manifest::{generate_signing_keypair, sign_manifest, verify_manifest};

    #[test]
    fn coalesces_adjacent_ranges_within_gap_and_chunk_limits() {
        let ranges = vec![
            ByteRange { offset: 100, length: 50 },
            ByteRange { offset: 160, length: 40 },      // gap 10 <= 64
            ByteRange { offset: 500, length: 100 },     // gap 300 > 64
        ];
        let merged = coalesce_ranges(&ranges, 64, 1024);
        assert_eq!(
            merged,
            vec![
                CoalescedRange { offset: 100, length: 100 },
                CoalescedRange { offset: 500, length: 100 },
            ]
        );
    }

    #[test]
    fn packs_reads_and_embeds_offline_setup_roundtrip() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("win-unpacked");
        fs::create_dir_all(src.join("resources")).unwrap();
        fs::write(src.join("Cherry Studio.exe"), b"fake-electron-binary").unwrap();
        fs::write(src.join("resources/app.asar"), b"fake-asar-payload-v1").unwrap();

        let stub_src = dir.path().join("stub.exe");
        fs::write(&stub_src, b"FAKE_PE_STUB_HEADER").unwrap();
        let bundle_path = dir.path().join("update.csbundle");

        let (priv_key, pub_key) = generate_signing_keypair();
        let mut manifest = pack_directory(
            &src,
            &bundle_path,
            "2.3.0",
            "x64",
            "latest",
            Some(&stub_src),
            None,
            3,
        )
        .unwrap();
        sign_manifest(&mut manifest, &priv_key, "k1").unwrap();

        // Thin binary without trailer returns None.
        assert!(open_embedded_payload(&stub_src).unwrap().is_none());

        // Offline assembled setup exposes verified manifest + readable bundle slice.
        let offline_exe = dir.path().join("Cherry-Studio-2.3.0-x64-setup.exe");
        assemble_offline_setup(&stub_src, &bundle_path, &manifest, &offline_exe).unwrap();

        let embedded = open_embedded_payload(&offline_exe)
            .unwrap()
            .expect("embedded payload must exist");
        verify_manifest(&embedded.manifest, &pub_key).unwrap();
        let asar = embedded
            .manifest
            .files
            .iter()
            .find(|f| f.path == "resources/app.asar")
            .unwrap();
        let compressed = embedded
            .bundle
            .read_range(asar.range.offset, asar.range.length)
            .unwrap();
        let raw = decompress_and_verify(&compressed, &asar.sha256, &asar.path).unwrap();
        assert_eq!(raw, b"fake-asar-payload-v1");
    }
}
