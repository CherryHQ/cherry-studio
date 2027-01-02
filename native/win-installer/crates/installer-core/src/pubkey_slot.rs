use std::fs;
use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::VerifyingKey;

use crate::error::{InstallerError, Result};

/// Split magic constants so the full 32-byte prefix + 16-byte suffix bracket only ever
/// appears contiguously inside `EMBEDDED_PUBLIC_KEY_SLOT` and never as a duplicate `.rodata`
/// comparison literal in `read_embedded_public_key`.
const MAGIC_PREFIX_A: &[u8; 16] = b"CHERRY_INSTALLER";
const MAGIC_PREFIX_B: &[u8; 16] = b"_PUBKEY_SLOT_V1:";
const MAGIC_SUFFIX: &[u8; 16] = b":PUBKEY_SLOT_END";

pub const PUBKEY_SLOT_PREFIX_LEN: usize = 32;
pub const PUBKEY_SLOT_PAYLOAD_LEN: usize = 64;
pub const PUBKEY_SLOT_SUFFIX_LEN: usize = 16;
pub const PUBKEY_SLOT_LEN: usize =
    PUBKEY_SLOT_PREFIX_LEN + PUBKEY_SLOT_PAYLOAD_LEN + PUBKEY_SLOT_SUFFIX_LEN;

/// Compile-time 112-byte template placed in a `#[used]` static inside `cherry-launcher` and
/// `cherry-updater` so binaries are 100% key-independent until `cherry-packager stamp-key`
/// stamps the release/preview Ed25519 public key right before Authenticode signing.
pub const PUBKEY_SLOT_TEMPLATE: [u8; PUBKEY_SLOT_LEN] = {
    let mut buf = [0u8; PUBKEY_SLOT_LEN];
    let mut i = 0;
    while i < 16 {
        buf[i] = MAGIC_PREFIX_A[i];
        buf[16 + i] = MAGIC_PREFIX_B[i];
        buf[PUBKEY_SLOT_PREFIX_LEN + PUBKEY_SLOT_PAYLOAD_LEN + i] = MAGIC_SUFFIX[i];
        i += 1;
    }
    buf
};

fn matches_slot_frame(slice: &[u8]) -> bool {
    slice.len() >= PUBKEY_SLOT_LEN
        && &slice[..16] == MAGIC_PREFIX_A
        && &slice[16..32] == MAGIC_PREFIX_B
        && &slice[PUBKEY_SLOT_PREFIX_LEN + PUBKEY_SLOT_PAYLOAD_LEN..PUBKEY_SLOT_LEN]
            == MAGIC_SUFFIX
}

/// Read a stamped Ed25519 base64 public key from `slot` using volatile reads so LLVM LTO
/// never constant-folds the zero-initialized template bytes away.
pub fn read_embedded_public_key(slot: &[u8; PUBKEY_SLOT_LEN]) -> Option<String> {
    let mut copy = [0u8; PUBKEY_SLOT_LEN];
    for (idx, dst) in copy.iter_mut().enumerate() {
        // SAFETY: `idx < PUBKEY_SLOT_LEN`, reading a valid byte from `slot`.
        *dst = unsafe { std::ptr::read_volatile(slot.as_ptr().add(idx)) };
    }
    if !matches_slot_frame(&copy) {
        return None;
    }
    let payload = &copy[PUBKEY_SLOT_PREFIX_LEN..PUBKEY_SLOT_PREFIX_LEN + PUBKEY_SLOT_PAYLOAD_LEN];
    let end = payload
        .iter()
        .position(|&b| b == 0)
        .unwrap_or(PUBKEY_SLOT_PAYLOAD_LEN);
    let raw = std::str::from_utf8(&payload[..end]).ok()?.trim();
    if raw.is_empty() {
        None
    } else {
        Some(raw.to_string())
    }
}

/// Validate that `public_key_b64` decodes to a valid 32-byte Ed25519 verifying key and fits
/// inside the binary slot.
pub fn validate_public_key_b64(public_key_b64: &str) -> Result<String> {
    let trimmed = public_key_b64.trim();
    if trimmed.is_empty() || trimmed.len() >= PUBKEY_SLOT_PAYLOAD_LEN {
        return Err(InstallerError::SignatureInvalid(
            "Ed25519 public key base64 is empty or exceeds slot size".into(),
        ));
    }
    let decoded = STANDARD.decode(trimmed).map_err(|e| {
        InstallerError::SignatureInvalid(format!("invalid base64 Ed25519 public key: {e}"))
    })?;
    let key_bytes: [u8; 32] = decoded.try_into().map_err(|_| {
        InstallerError::SignatureInvalid(
            "Ed25519 public key must decode to exactly 32 bytes".into(),
        )
    })?;
    VerifyingKey::from_bytes(&key_bytes).map_err(|e| {
        InstallerError::SignatureInvalid(format!("invalid Ed25519 verifying key: {e}"))
    })?;
    Ok(trimmed.to_string())
}

/// Locate the unique bracketed 112-byte public-key slot in `binary` and overwrite its 64-byte
/// payload with `public_key_b64` + zero padding.
pub fn stamp_public_key_in_bytes(binary: &mut [u8], public_key_b64: &str) -> Result<()> {
    let key = validate_public_key_b64(public_key_b64)?;
    let mut matches = Vec::new();
    let mut offset = 0usize;
    while offset + PUBKEY_SLOT_LEN <= binary.len() {
        if let Some(rel) = binary[offset..]
            .windows(MAGIC_PREFIX_A.len())
            .position(|w| w == MAGIC_PREFIX_A)
        {
            let pos = offset + rel;
            if pos + PUBKEY_SLOT_LEN <= binary.len() && matches_slot_frame(&binary[pos..]) {
                matches.push(pos);
                offset = pos + PUBKEY_SLOT_LEN;
            } else {
                offset = pos + 1;
            }
        } else {
            break;
        }
    }

    match matches.as_slice() {
        [pos] => {
            let payload_start = pos + PUBKEY_SLOT_PREFIX_LEN;
            let payload = &mut binary[payload_start..payload_start + PUBKEY_SLOT_PAYLOAD_LEN];
            payload.fill(0);
            payload[..key.len()].copy_from_slice(key.as_bytes());
            Ok(())
        }
        [] => Err(InstallerError::InvalidBundle(
            "binary does not contain CHERRY_INSTALLER_PUBKEY_SLOT_V1 slot".into(),
        )),
        _ => Err(InstallerError::InvalidBundle(format!(
            "binary contains {} duplicate public-key slots; expected exactly 1",
            matches.len()
        ))),
    }
}

/// Copy `input` to `output` and stamp `public_key_b64` into its embedded public-key slot
/// without modifying the cached `input` binary.
pub fn stamp_public_key_file(input: &Path, output: &Path, public_key_b64: &str) -> Result<()> {
    let mut bytes = fs::read(input).map_err(|e| InstallerError::io(input, e))?;
    stamp_public_key_in_bytes(&mut bytes, public_key_b64)?;
    if let Some(parent) = output.parent() {
        fs::create_dir_all(parent).map_err(|e| InstallerError::io(parent, e))?;
    }
    let tmp = output.with_extension(format!("stamp.{}.tmp", std::process::id()));
    fs::write(&tmp, &bytes).map_err(|e| InstallerError::io(&tmp, e))?;
    if let Ok(meta) = fs::metadata(input) {
        let _ = fs::set_permissions(&tmp, meta.permissions());
    }
    crate::state::atomic_replace(&tmp, output)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use tempfile::tempdir;

    use super::*;
    use crate::manifest::generate_signing_keypair;

    #[test]
    fn stamps_and_reads_embedded_public_key_and_rejects_invalid_inputs() {
        assert_eq!(read_embedded_public_key(&PUBKEY_SLOT_TEMPLATE), None);

        let (_priv_key, pub_key) = generate_signing_keypair();
        let mut fake_pe = vec![0x90u8; 64];
        fake_pe.extend_from_slice(&PUBKEY_SLOT_TEMPLATE);
        fake_pe.extend_from_slice(&[0xCCu8; 64]);

        stamp_public_key_in_bytes(&mut fake_pe, &pub_key).unwrap();
        let mut extracted = [0u8; PUBKEY_SLOT_LEN];
        extracted.copy_from_slice(&fake_pe[64..64 + PUBKEY_SLOT_LEN]);
        assert_eq!(
            read_embedded_public_key(&extracted).as_deref(),
            Some(pub_key.as_str())
        );

        // Re-stamping with a second key cleanly replaces the previous key without residual bytes.
        let (_priv2, pub_key2) = generate_signing_keypair();
        stamp_public_key_in_bytes(&mut fake_pe, &pub_key2).unwrap();
        extracted.copy_from_slice(&fake_pe[64..64 + PUBKEY_SLOT_LEN]);
        assert_eq!(
            read_embedded_public_key(&extracted).as_deref(),
            Some(pub_key2.as_str())
        );

        // Invalid base64 / wrong length / missing marker / duplicate marker must fail loudly.
        assert!(stamp_public_key_in_bytes(&mut fake_pe, "not-a-valid-key").is_err());
        let mut no_marker = vec![0u8; 128];
        assert!(stamp_public_key_in_bytes(&mut no_marker, &pub_key).is_err());
        let mut dup = Vec::new();
        dup.extend_from_slice(&PUBKEY_SLOT_TEMPLATE);
        dup.extend_from_slice(&PUBKEY_SLOT_TEMPLATE);
        assert!(stamp_public_key_in_bytes(&mut dup, &pub_key).is_err());

        // File round-trip leaves the cached unstamped input binary untouched.
        let dir = tempdir().unwrap();
        let inp = dir.path().join("unstamped.exe");
        let out = dir.path().join("stamped.exe");
        let mut original = vec![0x4Du8, 0x5A];
        original.extend_from_slice(&PUBKEY_SLOT_TEMPLATE);
        fs::write(&inp, &original).unwrap();
        stamp_public_key_file(&inp, &out, &pub_key).unwrap();
        assert_eq!(fs::read(&inp).unwrap(), original);
        let stamped_bytes = fs::read(&out).unwrap();
        let mut slot = [0u8; PUBKEY_SLOT_LEN];
        slot.copy_from_slice(&stamped_bytes[2..2 + PUBKEY_SLOT_LEN]);
        assert_eq!(
            read_embedded_public_key(&slot).as_deref(),
            Some(pub_key.as_str())
        );
    }
}
