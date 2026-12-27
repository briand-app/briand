use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::DateTime;
use dcap_qvl::{
    configs::RustCryptoConfig,
    quote::{Report, TDAttributes, TDReport10},
    verify::QuoteVerifier,
    QuoteCollateralV3,
};
use der::Decode as _;
use serde::{Deserialize, Serialize};
use x509_cert::{certificate::Rfc5280, crl::CertificateList};

use crate::ccel::verify_ccel_and_boot_params;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollateralInput {
    pub pck_crl_issuer_chain: String,
    pub root_ca_crl: String,
    pub pck_crl: String,
    pub tcb_info_issuer_chain: String,
    pub tcb_info: String,
    pub tcb_info_signature: String,
    pub qe_identity_issuer_chain: String,
    pub qe_identity: String,
    pub qe_identity_signature: String,
    #[serde(default)]
    pub pck_certificate_chain: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedRtMrsInput {
    pub rt_mr0: Option<String>,
    pub rt_mr1: Option<String>,
    pub rt_mr2: Option<String>,
    pub rt_mr3: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyRequest {
    /// Base64 or base64url raw Intel TDX Quote v4/v5 bytes.
    pub quote: String,
    pub collateral: CollateralInput,
    /// Verification timestamp in Unix seconds (anchored to browser clock).
    pub now_seconds: u64,
    /// Base64 or base64url expected 64-byte report_data commitment.
    pub expected_report_data: String,
    /// Expected 48-byte MR_TD (96 lowercase hex chars).
    pub expected_mr_td: String,
    #[serde(default)]
    pub expected_rt_mrs: Option<ExpectedRtMrsInput>,
    #[serde(default)]
    pub allowed_mr_owners: Option<Vec<String>>,
    #[serde(default)]
    pub expected_mr_config_id: Option<String>,
    /// Optional base64 or base64url ACPI CCEL event log bytes.
    #[serde(default)]
    pub ccel: Option<String>,
    #[serde(default = "default_true")]
    pub require_ccel: bool,
    pub expected_cmdline: String,
    pub expected_dm_verity_root_hash: String,
    #[serde(default = "default_true")]
    pub reject_migratable: bool,
    #[serde(default = "default_allowed_tcb_statuses")]
    pub allowed_tcb_statuses: Vec<String>,
}

fn default_true() -> bool {
    true
}

fn default_allowed_tcb_statuses() -> Vec<String> {
    vec!["UpToDate".to_string()]
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RtMrsOutput {
    pub rt_mr0: String,
    pub rt_mr1: String,
    pub rt_mr2: String,
    pub rt_mr3: String,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum VerifyResponse {
    Ok(VerifyOkBody),
    Err(VerifyErrBody),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyOkBody {
    pub ok: bool,
    pub tcb_status: String,
    pub advisory_ids: Vec<String>,
    pub mr_td: String,
    pub mr_owner: String,
    pub rt_mrs: RtMrsOutput,
    pub quote_version: u16,
    pub ccel_verified: bool,
}

#[derive(Debug, Serialize)]
pub struct VerifyErrBody {
    pub ok: bool,
    pub code: String,
    pub reason: String,
}

impl VerifyResponse {
    fn ok(body: VerifyOkBody) -> Self {
        Self::Ok(body)
    }

    fn err(code: impl Into<String>, reason: impl Into<String>) -> Self {
        Self::Err(VerifyErrBody {
            ok: false,
            code: code.into(),
            reason: reason.into(),
        })
    }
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

fn decode_b64_any(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("Empty base64 input".to_string());
    }
    if let Ok(bytes) = URL_SAFE_NO_PAD.decode(trimmed) {
        return Ok(bytes);
    }
    STANDARD
        .decode(trimmed)
        .map_err(|e| format!("Invalid base64 input: {e}"))
}

fn decode_crl_bytes(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim();
    if trimmed.starts_with("-----BEGIN") {
        // Strip PEM headers/footers and whitespace to get raw DER bytes.
        let body: String = trimmed
            .lines()
            .filter(|line| !line.starts_with("-----"))
            .collect();
        return STANDARD
            .decode(body)
            .map_err(|e| format!("Invalid PEM CRL body: {e}"));
    }
    decode_b64_any(trimmed)
}

fn decode_hex_fixed<const N: usize>(input: &str, label: &str) -> Result<[u8; N], String> {
    let trimmed = input.trim();
    if trimmed.len() != N * 2 {
        return Err(format!("{label} must be {} hex characters", N * 2));
    }
    let bytes = hex::decode(trimmed).map_err(|e| format!("Invalid hex for {label}: {e}"))?;
    let mut out = [0u8; N];
    out.copy_from_slice(&bytes);
    Ok(out)
}

fn check_crl_freshness(crl_der: &[u8], now_secs: u64, label: &str) -> Result<(), VerifyResponse> {
    let crl: CertificateList<Rfc5280> = CertificateList::from_der(crl_der)
        .map_err(|e| VerifyResponse::err("INVALID_CRL", format!("Failed to parse {label}: {e}")))?;
    let this_update = crl.tbs_cert_list.this_update.to_unix_duration().as_secs();
    let next_update = crl
        .tbs_cert_list
        .next_update
        .map(|t| t.to_unix_duration().as_secs())
        .ok_or_else(|| {
            VerifyResponse::err("INVALID_CRL", format!("{label} is missing required nextUpdate"))
        })?;
    if now_secs < this_update {
        return Err(VerifyResponse::err(
            "CRL_NOT_YET_VALID",
            format!("{label} is not yet valid (thisUpdate={this_update}, now={now_secs})"),
        ));
    }
    if now_secs > next_update {
        return Err(VerifyResponse::err(
            "EXPIRED_CRL",
            format!("{label} has expired (nextUpdate={next_update}, now={now_secs})"),
        ));
    }
    Ok(())
}

fn parse_rfc3339_secs(value: &str, label: &str) -> Result<u64, VerifyResponse> {
    let dt = DateTime::parse_from_rfc3339(value)
        .map_err(|e| VerifyResponse::err("INVALID_COLLATERAL", format!("Invalid {label}: {e}")))?;
    let ts = dt.timestamp();
    if ts < 0 {
        return Err(VerifyResponse::err(
            "INVALID_COLLATERAL",
            format!("Negative timestamp for {label}"),
        ));
    }
    Ok(ts as u64)
}

fn check_pcs_collateral_metadata_and_freshness(
    tcb_info_json: &str,
    qe_identity_json: &str,
    now_secs: u64,
) -> Result<(), VerifyResponse> {
    let tcb_val: serde_json::Value = serde_json::from_str(tcb_info_json)
        .map_err(|e| VerifyResponse::err("INVALID_COLLATERAL", format!("Invalid TCB Info JSON: {e}")))?;
    if tcb_val.get("id").and_then(|v| v.as_str()) != Some("TDX") {
        return Err(VerifyResponse::err(
            "INVALID_COLLATERAL",
            "TCB Info id must be 'TDX'",
        ));
    }
    if tcb_val.get("version").and_then(|v| v.as_u64()) != Some(3) {
        return Err(VerifyResponse::err(
            "INVALID_COLLATERAL",
            "TCB Info version must be 3",
        ));
    }
    let tcb_issue = tcb_val
        .get("issueDate")
        .and_then(|v| v.as_str())
        .ok_or_else(|| VerifyResponse::err("INVALID_COLLATERAL", "TCB Info missing issueDate"))?;
    let tcb_next = tcb_val
        .get("nextUpdate")
        .and_then(|v| v.as_str())
        .ok_or_else(|| VerifyResponse::err("INVALID_COLLATERAL", "TCB Info missing nextUpdate"))?;
    let tcb_issue_secs = parse_rfc3339_secs(tcb_issue, "TCBInfo.issueDate")?;
    let tcb_next_secs = parse_rfc3339_secs(tcb_next, "TCBInfo.nextUpdate")?;
    if now_secs < tcb_issue_secs {
        return Err(VerifyResponse::err(
            "COLLATERAL_NOT_YET_VALID",
            "TCB Info v3 is not yet valid",
        ));
    }
    if now_secs > tcb_next_secs {
        return Err(VerifyResponse::err(
            "EXPIRED_COLLATERAL",
            "TCB Info v3 has expired",
        ));
    }

    let qe_val: serde_json::Value = serde_json::from_str(qe_identity_json)
        .map_err(|e| VerifyResponse::err("INVALID_COLLATERAL", format!("Invalid QE Identity JSON: {e}")))?;
    if qe_val.get("id").and_then(|v| v.as_str()) != Some("TD_QE") {
        return Err(VerifyResponse::err(
            "INVALID_COLLATERAL",
            "QE Identity id must be 'TD_QE'",
        ));
    }
    let qe_issue = qe_val
        .get("issueDate")
        .and_then(|v| v.as_str())
        .ok_or_else(|| VerifyResponse::err("INVALID_COLLATERAL", "QE Identity missing issueDate"))?;
    let qe_next = qe_val
        .get("nextUpdate")
        .and_then(|v| v.as_str())
        .ok_or_else(|| VerifyResponse::err("INVALID_COLLATERAL", "QE Identity missing nextUpdate"))?;
    let qe_issue_secs = parse_rfc3339_secs(qe_issue, "QEIdentity.issueDate")?;
    let qe_next_secs = parse_rfc3339_secs(qe_next, "QEIdentity.nextUpdate")?;
    if now_secs < qe_issue_secs {
        return Err(VerifyResponse::err(
            "COLLATERAL_NOT_YET_VALID",
            "QE Identity is not yet valid",
        ));
    }
    if now_secs > qe_next_secs {
        return Err(VerifyResponse::err(
            "EXPIRED_COLLATERAL",
            "QE Identity has expired",
        ));
    }

    Ok(())
}

fn check_td_attributes(td_attrs_raw: [u8; 8], reject_migratable: bool) -> Result<(), VerifyResponse> {
    let attrs = TDAttributes::parse(td_attrs_raw)
        .map_err(|e| VerifyResponse::err("INVALID_TD_ATTRIBUTES", format!("Failed to parse TDATTRIBUTES: {e}")))?;
    if attrs.tud != 0 {
        return Err(VerifyResponse::err(
            "TD_DEBUG_ENABLED",
            format!("TDATTRIBUTES.TUD must be 0 (DEBUG=0), got 0x{:02x}", attrs.tud),
        ));
    }
    if attrs.other.perfmon {
        return Err(VerifyResponse::err(
            "TD_PERFMON_ENABLED",
            "TDATTRIBUTES.PERFMON must be 0",
        ));
    }
    if !attrs.sec.sept_ve_disable {
        return Err(VerifyResponse::err(
            "TD_SEPT_VE_DISABLE_OFF",
            "TDATTRIBUTES.SEPT_VE_DISABLE must be 1",
        ));
    }
    if attrs.reserved != 0 {
        return Err(VerifyResponse::err(
            "TD_ATTRIBUTES_RESERVED_NONZERO",
            format!("TDATTRIBUTES reserved bits must be 0, got 0x{:016x}", attrs.reserved),
        ));
    }
    if reject_migratable && attrs.sec.migratable {
        return Err(VerifyResponse::err(
            "TD_MIGRATABLE_REJECTED",
            "Migratable TD is forbidden by release policy",
        ));
    }
    Ok(())
}

fn check_quote_measurements(
    td10: &TDReport10,
    req: &VerifyRequest,
    expected_report_data: &[u8; 64],
) -> Result<bool, VerifyResponse> {
    if !constant_time_eq(&td10.report_data, expected_report_data) {
        return Err(VerifyResponse::err(
            "REPORT_DATA_MISMATCH",
            "Quote report_data does not match session binding commitment",
        ));
    }

    check_td_attributes(td10.td_attributes, req.reject_migratable)?;

    let expected_mr_td = decode_hex_fixed::<48>(&req.expected_mr_td, "expectedMrTd")
        .map_err(|r| VerifyResponse::err("INVALID_POLICY", r))?;
    if !constant_time_eq(&td10.mr_td, &expected_mr_td) {
        return Err(VerifyResponse::err(
            "MR_TD_MISMATCH",
            "Quote MR_TD does not match signed release manifest",
        ));
    }

    if let Some(expected_cfg) = &req.expected_mr_config_id {
        let cfg = decode_hex_fixed::<48>(expected_cfg, "expectedMrConfigId")
            .map_err(|r| VerifyResponse::err("INVALID_POLICY", r))?;
        if !constant_time_eq(&td10.mr_config_id, &cfg) {
            return Err(VerifyResponse::err(
                "MR_CONFIG_ID_MISMATCH",
                "Quote MR_CONFIG_ID does not match signed release manifest",
            ));
        }
    }

    if let Some(allowed) = &req.allowed_mr_owners {
        if allowed.is_empty() {
            return Err(VerifyResponse::err(
                "INVALID_POLICY",
                "allowedMrOwners must not be empty when specified",
            ));
        }
        let mut matched = false;
        for entry in allowed {
            let candidate = decode_hex_fixed::<48>(entry, "allowedMrOwners[]")
                .map_err(|r| VerifyResponse::err("INVALID_POLICY", r))?;
            if constant_time_eq(&td10.mr_owner, &candidate) {
                matched = true;
            }
        }
        if !matched {
            return Err(VerifyResponse::err(
                "MR_OWNER_MISMATCH",
                "Quote MR_OWNER (GCP PZID binding) is not in the manifest allowlist",
            ));
        }
    }

    let quoted_rtmrs = [td10.rt_mr0, td10.rt_mr1, td10.rt_mr2, td10.rt_mr3];
    if let Some(exp_rtmrs) = &req.expected_rt_mrs {
        let expected_list = [
            ("RT_MR0", &exp_rtmrs.rt_mr0),
            ("RT_MR1", &exp_rtmrs.rt_mr1),
            ("RT_MR2", &exp_rtmrs.rt_mr2),
            ("RT_MR3", &exp_rtmrs.rt_mr3),
        ];
        for (idx, (label, opt)) in expected_list.iter().enumerate() {
            if let Some(hex_val) = opt {
                let exp = decode_hex_fixed::<48>(hex_val, label)
                    .map_err(|r| VerifyResponse::err("INVALID_POLICY", r))?;
                if !constant_time_eq(&quoted_rtmrs[idx], &exp) {
                    return Err(VerifyResponse::err(
                        "RT_MR_MISMATCH",
                        format!("Quote {label} does not match signed release manifest"),
                    ));
                }
            }
        }
    }

    let ccel_bytes = match &req.ccel {
        Some(b64) if !b64.trim().is_empty() => {
            Some(decode_b64_any(b64).map_err(|r| VerifyResponse::err("INVALID_CCEL", r))?)
        }
        _ => None,
    };

    if req.require_ccel && ccel_bytes.is_none() {
        return Err(VerifyResponse::err(
            "CCEL_MISSING",
            "CCEL event log is required to verify kernel cmdline and dm-verity root hash",
        ));
    }

    if let Some(bytes) = ccel_bytes {
        verify_ccel_and_boot_params(
            &bytes,
            &quoted_rtmrs,
            &req.expected_cmdline,
            &req.expected_dm_verity_root_hash,
        )
        .map_err(|e| VerifyResponse::err(e.code, e.reason))?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Trims trailing zero-padding emitted by Linux `configfs-tsm` fixed-size buffers (e.g. GCP 8000 B)
/// past the exact Intel TDX Quote v4/v5 length. Rejects any non-zero trailing garbage.
pub(crate) fn trim_tdx_quote_padding(quote_bytes: &[u8]) -> Result<&[u8], VerifyResponse> {
    if quote_bytes.len() < 48 {
        return Err(VerifyResponse::err("INVALID_QUOTE", "Quote is too short"));
    }
    let quote_version = u16::from_le_bytes([quote_bytes[0], quote_bytes[1]]);
    let sig_len_offset = match quote_version {
        4 => 48usize.checked_add(584),
        5 => {
            if quote_bytes.len() < 54 {
                return Err(VerifyResponse::err("INVALID_QUOTE", "Quote v5 header truncated"));
            }
            let body_size = u32::from_le_bytes([
                quote_bytes[50],
                quote_bytes[51],
                quote_bytes[52],
                quote_bytes[53],
            ]) as usize;
            54usize.checked_add(body_size)
        }
        other => {
            return Err(VerifyResponse::err(
                "UNSUPPORTED_QUOTE_VERSION",
                format!("Only Intel TDX Quote v4 and v5 are accepted, got v{other}"),
            ));
        }
    }
    .ok_or_else(|| VerifyResponse::err("INVALID_QUOTE", "Quote length overflow"))?;

    let sig_len_end = sig_len_offset
        .checked_add(4)
        .ok_or_else(|| VerifyResponse::err("INVALID_QUOTE", "Quote length overflow"))?;
    let sig_len_slice = quote_bytes
        .get(sig_len_offset..sig_len_end)
        .ok_or_else(|| VerifyResponse::err("INVALID_QUOTE", "Quote signature length truncated"))?;
    let sig_len = u32::from_le_bytes([
        sig_len_slice[0],
        sig_len_slice[1],
        sig_len_slice[2],
        sig_len_slice[3],
    ]) as usize;
    let total_len = sig_len_end
        .checked_add(sig_len)
        .ok_or_else(|| VerifyResponse::err("INVALID_QUOTE", "Quote length overflow"))?;
    if total_len > quote_bytes.len() {
        return Err(VerifyResponse::err(
            "INVALID_QUOTE",
            "Quote truncated before declared signature length",
        ));
    }
    if !quote_bytes[total_len..].iter().all(|&b| b == 0) {
        return Err(VerifyResponse::err(
            "INVALID_QUOTE",
            "Non-zero trailing bytes found past Intel TDX quote length",
        ));
    }
    Ok(&quote_bytes[..total_len])
}

fn verify_with_verifier(
    req: &VerifyRequest,
    verifier: QuoteVerifier<RustCryptoConfig>,
) -> VerifyResponse {
    if req.allowed_tcb_statuses.is_empty() {
        return VerifyResponse::err(
            "INVALID_POLICY",
            "allowedTcbStatuses must contain at least one permitted status",
        );
    }

    let quote_bytes_raw = match decode_b64_any(&req.quote) {
        Ok(b) => b,
        Err(r) => return VerifyResponse::err("INVALID_QUOTE", r),
    };
    let quote_bytes = match trim_tdx_quote_padding(&quote_bytes_raw) {
        Ok(b) => b,
        Err(resp) => return resp,
    };
    let quote_version = u16::from_le_bytes([quote_bytes[0], quote_bytes[1]]);

    let expected_report_data_vec = match decode_b64_any(&req.expected_report_data) {
        Ok(b) if b.len() == 64 => b,
        Ok(b) => {
            return VerifyResponse::err(
                "INVALID_POLICY",
                format!("expectedReportData must be 64 bytes, got {}", b.len()),
            )
        }
        Err(r) => return VerifyResponse::err("INVALID_POLICY", r),
    };
    let mut expected_report_data = [0u8; 64];
    expected_report_data.copy_from_slice(&expected_report_data_vec);

    let root_ca_crl = match decode_crl_bytes(&req.collateral.root_ca_crl) {
        Ok(b) => b,
        Err(r) => return VerifyResponse::err("INVALID_CRL", r),
    };
    let pck_crl = match decode_crl_bytes(&req.collateral.pck_crl) {
        Ok(b) => b,
        Err(r) => return VerifyResponse::err("INVALID_CRL", r),
    };
    let tcb_info_signature = match decode_b64_any(&req.collateral.tcb_info_signature) {
        Ok(b) => b,
        Err(r) => return VerifyResponse::err("INVALID_COLLATERAL", r),
    };
    let qe_identity_signature = match decode_b64_any(&req.collateral.qe_identity_signature) {
        Ok(b) => b,
        Err(r) => return VerifyResponse::err("INVALID_COLLATERAL", r),
    };

    // Explicit offline CRL freshness check (fails closed on expired or missing nextUpdate).
    if let Err(resp) = check_crl_freshness(&root_ca_crl, req.now_seconds, "rootCaCrl") {
        return resp;
    }
    if let Err(resp) = check_crl_freshness(&pck_crl, req.now_seconds, "pckCrl") {
        return resp;
    }

    // Explicit PCS collateral schema & freshness check (TCB Info v3 / TDX, QE Identity / TD_QE).
    if let Err(resp) = check_pcs_collateral_metadata_and_freshness(
        &req.collateral.tcb_info,
        &req.collateral.qe_identity,
        req.now_seconds,
    ) {
        return resp;
    }

    let collateral = QuoteCollateralV3 {
        pck_crl_issuer_chain: req.collateral.pck_crl_issuer_chain.clone(),
        root_ca_crl,
        pck_crl,
        tcb_info_issuer_chain: req.collateral.tcb_info_issuer_chain.clone(),
        tcb_info: req.collateral.tcb_info.clone(),
        tcb_info_signature,
        qe_identity_issuer_chain: req.collateral.qe_identity_issuer_chain.clone(),
        qe_identity: req.collateral.qe_identity.clone(),
        qe_identity_signature,
        pck_certificate_chain: req.collateral.pck_certificate_chain.clone(),
    };

    let verified = match verifier
        .allow_debug(false)
        .allow_service_td(false)
        .verify(&quote_bytes, &collateral, req.now_seconds)
    {
        Ok(v) => v,
        Err(e) => {
            let msg = format!("{e:#}");
            let code = if msg.to_ascii_lowercase().contains("debug") {
                "TD_DEBUG_ENABLED"
            } else if msg.to_ascii_lowercase().contains("expired")
                || msg.to_ascii_lowercase().contains("nextupdate")
            {
                "EXPIRED_COLLATERAL"
            } else {
                "QUOTE_VERIFICATION_FAILED"
            };
            return VerifyResponse::err(code, msg);
        }
    };

    if !req.allowed_tcb_statuses.iter().any(|s| s == &verified.status) {
        return VerifyResponse::err(
            "TCB_STATUS_REJECTED",
            format!("Quote TCB status '{}' is not in allowedTcbStatuses", verified.status),
        );
    }

    let td10 = match verified.report {
        Report::TD10(ref r) => r,
        Report::TD15(ref r) => &r.base,
        Report::TD15Ex(ref r) => &r.base.base,
        Report::SgxEnclave(_) => {
            return VerifyResponse::err("UNSUPPORTED_TEE", "SGX quotes are rejected; Intel TDX required");
        }
    };

    let ccel_verified = match check_quote_measurements(td10, req, &expected_report_data) {
        Ok(v) => v,
        Err(resp) => return resp,
    };

    VerifyResponse::ok(VerifyOkBody {
        ok: true,
        tcb_status: verified.status,
        advisory_ids: verified.advisory_ids,
        mr_td: hex::encode(td10.mr_td),
        mr_owner: hex::encode(td10.mr_owner),
        rt_mrs: RtMrsOutput {
            rt_mr0: hex::encode(td10.rt_mr0),
            rt_mr1: hex::encode(td10.rt_mr1),
            rt_mr2: hex::encode(td10.rt_mr2),
            rt_mr3: hex::encode(td10.rt_mr3),
        },
        quote_version,
        ccel_verified,
    })
}

/// Production verification entrypoint hardcoded to Intel's embedded SGX/TDX Root CA.
/// Exposes zero root-CA override or `allow_debug` parameter.
pub fn verify_tdx_quote_prod(req: &VerifyRequest) -> VerifyResponse {
    verify_with_verifier(req, QuoteVerifier::new_prod().with_config::<RustCryptoConfig>())
}

#[cfg(test)]
pub(crate) fn verify_td_attributes_for_test(
    td_attrs_raw: [u8; 8],
    reject_migratable: bool,
) -> Result<(), String> {
    check_td_attributes(td_attrs_raw, reject_migratable).map_err(|resp| match resp {
        VerifyResponse::Err(e) => format!("{}: {}", e.code, e.reason),
        VerifyResponse::Ok(_) => "unexpected ok".to_string(),
    })
}
