use sha2::{Digest, Sha384};

pub const ALG_ID_SHA1: u16 = 0x0004;
pub const ALG_ID_SHA256: u16 = 0x000B;
pub const ALG_ID_SHA384: u16 = 0x000C;
pub const ALG_ID_SHA512: u16 = 0x000D;

pub const EV_NO_ACTION: u32 = 0x0000_0003;
pub const EV_EVENT_TAG: u32 = 0x0000_0006;
pub const EV_IPL: u32 = 0x0000_000D;

/// Maximum bounds to prevent DoS/OOM on untrusted event log payloads.
const MAX_CCEL_BYTES: usize = 4 * 1024 * 1024;
const MAX_EVENT_COUNT: usize = 8192;
const MAX_DIGEST_COUNT: usize = 16;
const MAX_EVENT_SIZE: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CcelVerificationOutput {
    pub replayed_rtmrs: [[u8; 48]; 4],
    pub event_count: usize,
    pub observed_cmdline: String,
    pub observed_dm_verity_root_hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CcelError {
    pub code: &'static str,
    pub reason: String,
}

impl CcelError {
    fn new(code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            code,
            reason: reason.into(),
        }
    }
}

fn digest_len_for_alg(alg_id: u16) -> Result<usize, CcelError> {
    match alg_id {
        ALG_ID_SHA1 => Ok(20),
        ALG_ID_SHA256 => Ok(32),
        ALG_ID_SHA384 => Ok(48),
        ALG_ID_SHA512 => Ok(64),
        other => Err(CcelError::new(
            "CCEL_UNSUPPORTED_ALG",
            format!("Unsupported CCEL digest algorithm id: 0x{other:04x}"),
        )),
    }
}

fn read_u16_le(buf: &[u8], offset: &mut usize) -> Result<u16, CcelError> {
    let end = offset
        .checked_add(2)
        .ok_or_else(|| CcelError::new("CCEL_TRUNCATED", "CCEL offset overflow"))?;
    let slice = buf
        .get(*offset..end)
        .ok_or_else(|| CcelError::new("CCEL_TRUNCATED", "Unexpected end of CCEL reading u16"))?;
    *offset = end;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(buf: &[u8], offset: &mut usize) -> Result<u32, CcelError> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| CcelError::new("CCEL_TRUNCATED", "CCEL offset overflow"))?;
    let slice = buf
        .get(*offset..end)
        .ok_or_else(|| CcelError::new("CCEL_TRUNCATED", "Unexpected end of CCEL reading u32"))?;
    *offset = end;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_slice<'a>(buf: &'a [u8], offset: &mut usize, len: usize) -> Result<&'a [u8], CcelError> {
    let end = offset
        .checked_add(len)
        .ok_or_else(|| CcelError::new("CCEL_TRUNCATED", "CCEL offset overflow"))?;
    let slice = buf
        .get(*offset..end)
        .ok_or_else(|| CcelError::new("CCEL_TRUNCATED", "Unexpected end of CCEL payload"))?;
    *offset = end;
    Ok(slice)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Decodes a UTF-8 or UTF-16LE NUL-trimmed event payload (e.g., systemd-stub/GRUB cmdline).
fn decode_cmdline_bytes(bytes: &[u8]) -> Option<String> {
    let trimmed = {
        let mut s = bytes;
        while s.ends_with(&[0, 0]) {
            s = &s[..s.len() - 2];
        }
        while s.ends_with(&[0]) {
            s = &s[..s.len() - 1];
        }
        s
    };
    if trimmed.is_empty() {
        return None;
    }
    // Detect UTF-16LE (alternating ASCII + NUL bytes).
    if trimmed.len() >= 4 && trimmed.len() % 2 == 0 {
        let odd_zeros = trimmed.iter().skip(1).step_by(2).filter(|&&b| b == 0).count();
        let pairs = trimmed.len() / 2;
        if odd_zeros * 4 >= pairs * 3 {
            let units: Vec<u16> = trimmed
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            let s = String::from_utf16(&units).ok()?;
            return Some(s.trim_end_matches('\0').trim().to_string());
        }
    }
    let s = core::str::from_utf8(trimmed).ok()?;
    Some(s.trim_end_matches('\0').trim().to_string())
}

/// Extracts `roothash=<64-hex>` token from a Linux kernel command line.
pub fn extract_roothash_from_cmdline(cmdline: &str) -> Option<String> {
    for token in cmdline.split_whitespace() {
        if let Some(val) = token.strip_prefix("roothash=") {
            let cleaned = val.trim_matches('"').trim_matches('\'').to_ascii_lowercase();
            if cleaned.len() == 64 && cleaned.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Some(cleaned);
            }
        }
    }
    None
}

/// Replays a UEFI CC Event Log (`mr_index`, `event_type`, `digest_count`, digests, `event_size`, `event`),
/// handles the legacy `TCG_PCR_EVENT` SpecID header (both `mr_index=0` and GCP TDVF's `mr_index=1`)
/// and uniform `0xFF` / `0x00` tail padding, verifies exact equality with quoted `RTMR[0..4]`,
/// and returns observed kernel `cmdline` / `dm-verity` root hashes.
pub(crate) fn replay_ccel_internal(
    ccel_bytes: &[u8],
    quoted_rtmrs: &[[u8; 48]; 4],
) -> Result<(CcelReplayState, Vec<String>, Vec<String>), CcelError> {
    if ccel_bytes.is_empty() {
        return Err(CcelError::new("CCEL_EMPTY", "CCEL event log is empty"));
    }
    if ccel_bytes.len() > MAX_CCEL_BYTES {
        return Err(CcelError::new("CCEL_TOO_LARGE", "CCEL event log exceeds size bound"));
    }

    let mut replayed = [[0u8; 48]; 4];
    let mut offset = 0usize;
    let mut event_count = 0usize;
    let mut observed_cmdlines: Vec<String> = Vec::new();
    let mut observed_roothashes: Vec<String> = Vec::new();

    while offset < ccel_bytes.len() {
        if event_count >= MAX_EVENT_COUNT {
            return Err(CcelError::new("CCEL_TOO_MANY_EVENTS", "CCEL exceeds max event count"));
        }

        // Uniform trailing padding emitted by ACPI CCEL fixed-size buffers (GCP TDVF fills unused tail with 0xFF;
        // some firmware fills with 0x00). Verify ALL remaining bytes match the sentinel so no events can hide after it.
        if ccel_bytes.len() - offset >= 8 {
            let head_mr = u32::from_le_bytes([
                ccel_bytes[offset],
                ccel_bytes[offset + 1],
                ccel_bytes[offset + 2],
                ccel_bytes[offset + 3],
            ]);
            let head_et = u32::from_le_bytes([
                ccel_bytes[offset + 4],
                ccel_bytes[offset + 5],
                ccel_bytes[offset + 6],
                ccel_bytes[offset + 7],
            ]);
            if head_mr == 0xFFFF_FFFF && head_et == 0xFFFF_FFFF {
                if !ccel_bytes[offset..].iter().all(|&b| b == 0xFF) {
                    return Err(CcelError::new(
                        "CCEL_TRAILING_DATA",
                        "Non-0xFF bytes found after CCEL 0xFF padding sentinel",
                    ));
                }
                break;
            }
            if head_mr == 0
                && head_et == 0
                && ccel_bytes.len() - offset >= 12
                && ccel_bytes[offset + 8..offset + 12].iter().all(|&b| b == 0)
            {
                if !ccel_bytes[offset..].iter().all(|&b| b == 0x00) {
                    return Err(CcelError::new(
                        "CCEL_TRAILING_DATA",
                        "Non-zero bytes found after CCEL zero padding sentinel",
                    ));
                }
                break;
            }
        }

        // Per TCG PC Client / UEFI CC Event Log spec, the initial entry (offset 0)
        // is a legacy `TCG_PCR_EVENT` header: `mr_index (u32) = 0` or `1` (GCP TDVF uses 1),
        // `event_type (u32) = EV_NO_ACTION`, fixed 20-byte zero digest, `event_size (u32)`,
        // and `"Spec ID Event03\0"` payload — NOT a crypto-agile `digest_count` header.
        let first_mr = if offset == 0 && ccel_bytes.len() >= 32 {
            u32::from_le_bytes([ccel_bytes[0], ccel_bytes[1], ccel_bytes[2], ccel_bytes[3]])
        } else {
            u32::MAX
        };
        let is_legacy_spec_id_header = offset == 0
            && ccel_bytes.len() >= 32
            && (first_mr == 0 || first_mr == 1)
            && u32::from_le_bytes([ccel_bytes[4], ccel_bytes[5], ccel_bytes[6], ccel_bytes[7]]) == EV_NO_ACTION
            && ccel_bytes[8..28].iter().all(|&b| b == 0);

        if is_legacy_spec_id_header {
            offset = 28;
            let event_size = read_u32_le(ccel_bytes, &mut offset)? as usize;
            if event_size > MAX_EVENT_SIZE {
                return Err(CcelError::new(
                    "CCEL_EVENT_TOO_LARGE",
                    format!("CCEL SpecID event_size {event_size} exceeds max {MAX_EVENT_SIZE}"),
                ));
            }
            let event_data = read_slice(ccel_bytes, &mut offset, event_size)?;
            if !event_data.starts_with(b"Spec ID Event") {
                return Err(CcelError::new(
                    "CCEL_INVALID_HEADER",
                    "Legacy CCEL EV_NO_ACTION header missing 'Spec ID Event' signature",
                ));
            }
            event_count += 1;
            continue;
        }

        // Standard crypto-agile CCEL event layout: mr_index (u32), event_type (u32), digest_count (u32), digests[], event_size (u32), event[].
        let mr_index = read_u32_le(ccel_bytes, &mut offset)?;
        let event_type = read_u32_le(ccel_bytes, &mut offset)?;
        let digest_count = read_u32_le(ccel_bytes, &mut offset)? as usize;

        if digest_count > MAX_DIGEST_COUNT {
            return Err(CcelError::new(
                "CCEL_INVALID_DIGEST_COUNT",
                format!("CCEL digest_count {digest_count} exceeds max {MAX_DIGEST_COUNT}"),
            ));
        }

        let mut sha384_digest: Option<[u8; 48]> = None;
        for _ in 0..digest_count {
            let alg_id = read_u16_le(ccel_bytes, &mut offset)?;
            let dlen = digest_len_for_alg(alg_id)?;
            let dbytes = read_slice(ccel_bytes, &mut offset, dlen)?;
            if alg_id == ALG_ID_SHA384 {
                if sha384_digest.is_some() {
                    return Err(CcelError::new(
                        "CCEL_DUPLICATE_SHA384",
                        "CCEL event contains duplicate SHA-384 digests",
                    ));
                }
                let mut arr = [0u8; 48];
                arr.copy_from_slice(dbytes);
                sha384_digest = Some(arr);
            }
        }

        let event_size = read_u32_le(ccel_bytes, &mut offset)? as usize;
        if event_size > MAX_EVENT_SIZE {
            return Err(CcelError::new(
                "CCEL_EVENT_TOO_LARGE",
                format!("CCEL event_size {event_size} exceeds max {MAX_EVENT_SIZE}"),
            ));
        }
        let event_data = read_slice(ccel_bytes, &mut offset, event_size)?;
        event_count += 1;

        if event_type == EV_NO_ACTION {
            continue;
        }

        // Map TCG CC MR index: 0 = MRTD (static), 1..=4 = RTMR[0..4].
        if (1..=4).contains(&mr_index) {
            let digest = sha384_digest.ok_or_else(|| {
                CcelError::new(
                    "CCEL_MISSING_SHA384",
                    format!("CCEL event for mr_index={mr_index} is missing a SHA-384 digest"),
                )
            })?;
            let rtmr_idx = (mr_index - 1) as usize;
            let mut hasher = Sha384::new();
            hasher.update(replayed[rtmr_idx]);
            hasher.update(digest);
            let next = hasher.finalize();
            replayed[rtmr_idx].copy_from_slice(&next);

            // Parse cmdline / dm-verity measurements strictly from digest-bound events.
            // No generic/unbound fallback is permitted.
            //
            // 1. GRUB `kernel_cmdline: <payload>[\0]`: must be EV_IPL in RTMR[2] (mr_index=3).
            //    Verified byte-for-byte against GCP C3 fixtures: GRUB hashes the UTF-8 payload
            //    after `b"kernel_cmdline: "` with no trailing NUL byte.
            if event_data.starts_with(b"kernel_cmdline:") {
                if event_type == EV_IPL && mr_index == 3 {
                    let trimmed = event_data.strip_suffix(&[0]).unwrap_or(event_data);
                    let payload = trimmed.strip_prefix(b"kernel_cmdline: ").ok_or_else(|| {
                        CcelError::new(
                            "CCEL_CMDLINE_DIGEST_MISMATCH",
                            "Malformed GRUB kernel_cmdline event prefix",
                        )
                    })?;
                    let expected_digest = Sha384::digest(payload);
                    if !constant_time_eq(&digest, &expected_digest) {
                        return Err(CcelError::new(
                            "CCEL_CMDLINE_DIGEST_MISMATCH",
                            "CCEL GRUB kernel_cmdline digest does not match payload",
                        ));
                    }
                    let cmd = core::str::from_utf8(payload)
                        .map_err(|_| {
                            CcelError::new(
                                "CCEL_CMDLINE_DIGEST_MISMATCH",
                                "CCEL GRUB kernel_cmdline payload is not valid UTF-8",
                            )
                        })?
                        .trim()
                        .to_string();
                    if let Some(rh) = extract_roothash_from_cmdline(&cmd) {
                        observed_roothashes.push(rh);
                    }
                    observed_cmdlines.push(cmd);
                }
            } else if mr_index == 3 && (event_type == EV_IPL || event_type == EV_EVENT_TAG) {
                // 2. Explicit Briand-tagged events (`briand-cmdline:`, `briand-dm-verity:`),
                //    restricted to RTMR[2] (mr_index=3) matching GRUB `kernel_cmdline:`,
                //    where the SHA-384 digest covers the full `event_data`.
                if let Some(text) = decode_cmdline_bytes(event_data) {
                    if let Some(stripped) = text.strip_prefix("briand-cmdline:") {
                        let cmd = stripped.trim().to_string();
                        let expected_digest = Sha384::digest(event_data);
                        if !constant_time_eq(&digest, &expected_digest) {
                            return Err(CcelError::new(
                                "CCEL_CMDLINE_DIGEST_MISMATCH",
                                "CCEL cmdline event digest does not match event payload",
                            ));
                        }
                        if let Some(rh) = extract_roothash_from_cmdline(&cmd) {
                            observed_roothashes.push(rh);
                        }
                        observed_cmdlines.push(cmd);
                    } else if let Some(stripped) = text.strip_prefix("briand-dm-verity:") {
                        let rh = stripped.trim().to_ascii_lowercase();
                        let expected_digest = Sha384::digest(event_data);
                        if !constant_time_eq(&digest, &expected_digest) {
                            return Err(CcelError::new(
                                "CCEL_DM_VERITY_DIGEST_MISMATCH",
                                "CCEL dm-verity event digest does not match event payload",
                            ));
                        }
                        observed_roothashes.push(rh);
                    }
                }
            }
        } else if mr_index != 0 {
            return Err(CcelError::new(
                "CCEL_INVALID_MR_INDEX",
                format!("Invalid CCEL mr_index: {mr_index}"),
            ));
        }
    }

    // All 4 RTMRs must match the attested TD quote exactly.
    for idx in 0..4 {
        if !constant_time_eq(&replayed[idx], &quoted_rtmrs[idx]) {
            return Err(CcelError::new(
                "CCEL_RTMR_MISMATCH",
                format!(
                    "Replayed RTMR[{idx}] ({}) does not match quote RTMR[{idx}] ({})",
                    hex::encode(replayed[idx]),
                    hex::encode(quoted_rtmrs[idx])
                ),
            ));
        }
    }

    Ok((
        CcelReplayState {
            replayed_rtmrs: replayed,
            event_count,
        },
        observed_cmdlines,
        observed_roothashes,
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CcelReplayState {
    pub replayed_rtmrs: [[u8; 48]; 4],
    pub event_count: usize,
}

/// Parses a UEFI CC Event Log, replays SHA-384 digests into `RTMR[0..4]`, verifies exact equality
/// with quoted `RTMR[0..4]`, and verifies the measured kernel `cmdline` and `dm-verity` root hash.
pub fn verify_ccel_and_boot_params(
    ccel_bytes: &[u8],
    quoted_rtmrs: &[[u8; 48]; 4],
    expected_cmdline: &str,
    expected_dm_verity_root_hash: &str,
) -> Result<CcelVerificationOutput, CcelError> {
    let expected_hash_lower = expected_dm_verity_root_hash.to_ascii_lowercase();
    if expected_hash_lower.len() != 64 || !expected_hash_lower.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(CcelError::new(
            "CCEL_POLICY_INVALID",
            "expectedDmVerityRootHash must be 64 hex characters",
        ));
    }

    let (state, observed_cmdlines, observed_roothashes) = replay_ccel_internal(ccel_bytes, quoted_rtmrs)?;
    let replayed = state.replayed_rtmrs;
    let event_count = state.event_count;

    // Reject missing or conflicting kernel command lines.
    if observed_cmdlines.is_empty() {
        return Err(CcelError::new(
            "CCEL_CMDLINE_MISSING",
            "CCEL did not contain a measured kernel cmdline event",
        ));
    }
    let first_cmdline = &observed_cmdlines[0];
    if observed_cmdlines.iter().any(|c| c != first_cmdline) {
        return Err(CcelError::new(
            "CCEL_CMDLINE_CONFLICT",
            "CCEL contained conflicting kernel cmdline events",
        ));
    }
    if first_cmdline != expected_cmdline {
        return Err(CcelError::new(
            "CCEL_CMDLINE_MISMATCH",
            "Measured kernel cmdline does not match signed release manifest",
        ));
    }

    // Reject missing or conflicting dm-verity root hashes.
    if observed_roothashes.is_empty() {
        return Err(CcelError::new(
            "CCEL_DM_VERITY_MISSING",
            "CCEL did not contain a measured dm-verity root hash",
        ));
    }
    let first_rh = &observed_roothashes[0];
    if observed_roothashes.iter().any(|rh| rh != first_rh) {
        return Err(CcelError::new(
            "CCEL_DM_VERITY_CONFLICT",
            "CCEL contained conflicting dm-verity root hash events",
        ));
    }
    if first_rh != &expected_hash_lower {
        return Err(CcelError::new(
            "CCEL_DM_VERITY_MISMATCH",
            "Measured dm-verity root hash does not match signed release manifest",
        ));
    }

    Ok(CcelVerificationOutput {
        replayed_rtmrs: replayed,
        event_count,
        observed_cmdline: first_cmdline.clone(),
        observed_dm_verity_root_hash: first_rh.clone(),
    })
}
