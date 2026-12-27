pub mod ccel;
pub mod verifier;

use verifier::{verify_tdx_quote_prod, VerifyRequest, VerifyResponse};
use wasm_bindgen::prelude::*;

/// Verifies an Intel TDX Quote v4/v5 offline against Intel's embedded Root CA,
/// bundled PCS collateral (`TCB Info v3`, `QE Identity`, `Root CA CRL`, `PCK CRL`),
/// `TDATTRIBUTES`, `MR_OWNER`, and `CCEL` replay.
///
/// Accepts and returns JSON matching `@briand/shared/confidential-attestation`'s
/// `TdxVerifyRequest` / `TdxVerifyBackendResult` contract.
#[wasm_bindgen]
pub fn verify_tdx_quote_json(request_json: &str) -> String {
    let response = match serde_json::from_str::<VerifyRequest>(request_json) {
        Ok(req) => verify_tdx_quote_prod(&req),
        Err(err) => VerifyResponse::Err(verifier::VerifyErrBody {
            ok: false,
            code: "INVALID_REQUEST".to_string(),
            reason: format!("Malformed verifier request JSON: {err}"),
        }),
    };
    serde_json::to_string(&response).unwrap_or_else(|_| {
        r#"{"ok":false,"code":"SERIALIZE_ERROR","reason":"Failed to serialize verifier output"}"#
            .to_string()
    })
}

#[wasm_bindgen]
pub fn verifier_version() -> String {
    concat!("briand-tdx-verifier/", env!("CARGO_PKG_VERSION"), "+dcap-qvl-0.7.1").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ccel::{verify_ccel_and_boot_params, EV_IPL, EV_NO_ACTION};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use dcap_qvl::quote::Quote;
    use der::Decode as _;
    use scale::Decode as _;
    use serde_json::Value;
    use sha2::{Digest, Sha384};
    use x509_cert::{certificate::Rfc5280, crl::CertificateList};

    const SAMPLE_QUOTE_V4: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/tdx_quote_v4"
    ));
    const SAMPLE_COLLATERAL_V4: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/tdx_quote_v4_collateral.json"
    ));
    const SAMPLE_QUOTE_V5: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/tdx_quote_v5"
    ));
    const SAMPLE_COLLATERAL_V5: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/tdx_quote_v5_collateral.json"
    ));

    fn collateral_from_sample_json(json_str: &str) -> (verifier::CollateralInput, u64) {
        let v: Value = serde_json::from_str(json_str).unwrap();
        let hex_to_b64 = |s: &str| STANDARD.encode(hex::decode(s).unwrap());
        let root_ca_crl_der = hex::decode(v["root_ca_crl"].as_str().unwrap()).unwrap();
        let pck_crl_der = hex::decode(v["pck_crl"].as_str().unwrap()).unwrap();
        let tcb_info = v["tcb_info"].as_str().unwrap().to_string();
        let qe_identity = v["qe_identity"].as_str().unwrap().to_string();

        let parse_ts = |s: &str| chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp() as u64;
        let tcb_v: Value = serde_json::from_str(&tcb_info).unwrap();
        let qe_v: Value = serde_json::from_str(&qe_identity).unwrap();
        let mut not_before = parse_ts(tcb_v["issueDate"].as_str().unwrap())
            .max(parse_ts(qe_v["issueDate"].as_str().unwrap()));
        let mut not_after = parse_ts(tcb_v["nextUpdate"].as_str().unwrap())
            .min(parse_ts(qe_v["nextUpdate"].as_str().unwrap()));

        for crl_der in [&root_ca_crl_der[..], &pck_crl_der[..]] {
            let crl: CertificateList<Rfc5280> = CertificateList::from_der(crl_der).unwrap();
            not_before = not_before.max(crl.tbs_cert_list.this_update.to_unix_duration().as_secs());
            if let Some(next) = crl.tbs_cert_list.next_update {
                not_after = not_after.min(next.to_unix_duration().as_secs());
            }
        }
        assert!(not_before <= not_after);
        let now_secs = not_before + (not_after - not_before) / 2;

        (
            verifier::CollateralInput {
                pck_crl_issuer_chain: v["pck_crl_issuer_chain"].as_str().unwrap().to_string(),
                root_ca_crl: STANDARD.encode(&root_ca_crl_der),
                pck_crl: STANDARD.encode(&pck_crl_der),
                tcb_info_issuer_chain: v["tcb_info_issuer_chain"].as_str().unwrap().to_string(),
                tcb_info,
                tcb_info_signature: hex_to_b64(v["tcb_info_signature"].as_str().unwrap()),
                qe_identity_issuer_chain: v["qe_identity_issuer_chain"].as_str().unwrap().to_string(),
                qe_identity,
                qe_identity_signature: hex_to_b64(v["qe_identity_signature"].as_str().unwrap()),
                pck_certificate_chain: None,
            },
            now_secs,
        )
    }

    fn build_ccel_entry(mr_index: u32, event_type: u32, sha384_digest: [u8; 48], event: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&mr_index.to_le_bytes());
        out.extend_from_slice(&event_type.to_le_bytes());
        out.extend_from_slice(&1u32.to_le_bytes()); // digest_count = 1
        out.extend_from_slice(&0x000Cu16.to_le_bytes()); // SHA-384
        out.extend_from_slice(&sha384_digest);
        out.extend_from_slice(&(event.len() as u32).to_le_bytes());
        out.extend_from_slice(event);
        out
    }

    fn extend_rtmr(rtmr: &mut [u8; 48], digest: [u8; 48]) {
        let mut h = Sha384::new();
        h.update(*rtmr);
        h.update(digest);
        rtmr.copy_from_slice(&h.finalize());
    }

    #[test]
    fn verifies_real_intel_tdx_v4_and_v5_samples() {
        for (label, quote_bytes, coll_json) in [
            ("v4", SAMPLE_QUOTE_V4, SAMPLE_COLLATERAL_V4),
            ("v5", SAMPLE_QUOTE_V5, SAMPLE_COLLATERAL_V5),
        ] {
            let mut slice = quote_bytes;
            let parsed = Quote::decode(&mut slice).unwrap();
            let td10 = parsed.report.as_td10().unwrap();
            let (collateral, now_secs) = collateral_from_sample_json(coll_json);

            let req = VerifyRequest {
                quote: STANDARD.encode(quote_bytes),
                collateral,
                now_seconds: now_secs,
                expected_report_data: STANDARD.encode(td10.report_data),
                expected_mr_td: hex::encode(td10.mr_td),
                expected_rt_mrs: Some(verifier::ExpectedRtMrsInput {
                    rt_mr0: Some(hex::encode(td10.rt_mr0)),
                    rt_mr1: Some(hex::encode(td10.rt_mr1)),
                    rt_mr2: Some(hex::encode(td10.rt_mr2)),
                    rt_mr3: Some(hex::encode(td10.rt_mr3)),
                }),
                allowed_mr_owners: Some(vec![hex::encode(td10.mr_owner)]),
                expected_mr_config_id: None,
                ccel: None,
                require_ccel: false,
                expected_cmdline: "console=ttyS0 roothash=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
                expected_dm_verity_root_hash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string(),
                reject_migratable: true,
                allowed_tcb_statuses: vec![
                    "UpToDate".to_string(),
                    "SWHardeningNeeded".to_string(),
                    "ConfigurationNeeded".to_string(),
                    "ConfigurationAndSWHardeningNeeded".to_string(),
                    "OutOfDate".to_string(),
                    "OutOfDateConfigurationNeeded".to_string(),
                ],
            };

            let resp = verify_tdx_quote_prod(&req);
            match resp {
                VerifyResponse::Ok(body) => {
                    assert!(body.ok);
                    assert_eq!(body.mr_td, hex::encode(td10.mr_td));
                    assert_eq!(body.mr_owner, hex::encode(td10.mr_owner));
                    if label == "v4" {
                        assert_eq!(body.quote_version, 4);
                    } else {
                        assert_eq!(body.quote_version, 5);
                    }
                }
                VerifyResponse::Err(e) => {
                    panic!("Expected sample {label} quote to verify, got {}: {}", e.code, e.reason);
                }
            }
        }
    }

    #[test]
    fn rejects_tampered_quote_debug_bit_wrong_mr_owner_and_expired_crl() {
        let mut slice = SAMPLE_QUOTE_V4;
        let parsed = Quote::decode(&mut slice).unwrap();
        let td10 = parsed.report.as_td10().unwrap();
        let (base_coll, now_secs) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        let allowed_statuses = vec![
            "UpToDate".to_string(),
            "SWHardeningNeeded".to_string(),
            "ConfigurationNeeded".to_string(),
            "ConfigurationAndSWHardeningNeeded".to_string(),
            "OutOfDate".to_string(),
            "OutOfDateConfigurationNeeded".to_string(),
        ];

        // 1. Tampered quote byte (flip bit in report_data inside body)
        let mut tampered = SAMPLE_QUOTE_V4.to_vec();
        tampered[100] ^= 0x01;
        let req_tampered = VerifyRequest {
            quote: STANDARD.encode(&tampered),
            collateral: serde_json::from_str(&serde_json::to_string(&serde_json::json!({
                "pckCrlIssuerChain": base_coll.pck_crl_issuer_chain,
                "rootCaCrl": base_coll.root_ca_crl,
                "pckCrl": base_coll.pck_crl,
                "tcbInfoIssuerChain": base_coll.tcb_info_issuer_chain,
                "tcbInfo": base_coll.tcb_info,
                "tcbInfoSignature": base_coll.tcb_info_signature,
                "qeIdentityIssuerChain": base_coll.qe_identity_issuer_chain,
                "qeIdentity": base_coll.qe_identity,
                "qeIdentitySignature": base_coll.qe_identity_signature,
            })).unwrap()).unwrap(),
            now_seconds: now_secs,
            expected_report_data: STANDARD.encode(td10.report_data),
            expected_mr_td: hex::encode(td10.mr_td),
            expected_rt_mrs: None,
            allowed_mr_owners: None,
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses.clone(),
        };
        assert!(matches!(verify_tdx_quote_prod(&req_tampered), VerifyResponse::Err { .. }));

        // 2. DEBUG=1 attribute check
        let mut debug_attrs = td10.td_attributes;
        debug_attrs[0] |= 0x01;
        let debug_err = verifier::verify_td_attributes_for_test(debug_attrs, true).unwrap_err();
        assert!(debug_err.contains("TD_DEBUG_ENABLED"));

        // 3. PERFMON=1 attribute check
        let mut perfmon_attrs = 0u64;
        perfmon_attrs |= 1u64 << 28; // SEPT_VE_DISABLE=1
        perfmon_attrs |= 1u64 << 63; // PERFMON=1
        let perf_err = verifier::verify_td_attributes_for_test(perfmon_attrs.to_le_bytes(), true).unwrap_err();
        assert!(perf_err.contains("TD_PERFMON_ENABLED"));

        // 4. SEPT_VE_DISABLE=0 attribute check
        let sept_err = verifier::verify_td_attributes_for_test(0u64.to_le_bytes(), true).unwrap_err();
        assert!(sept_err.contains("TD_SEPT_VE_DISABLE_OFF"));

        // 5. Wrong MR_OWNER
        let (coll_owner, _) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        let req_owner = VerifyRequest {
            quote: STANDARD.encode(SAMPLE_QUOTE_V4),
            collateral: coll_owner,
            now_seconds: now_secs,
            expected_report_data: STANDARD.encode(td10.report_data),
            expected_mr_td: hex::encode(td10.mr_td),
            expected_rt_mrs: None,
            allowed_mr_owners: Some(vec!["ab".repeat(48)]),
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses.clone(),
        };
        match verify_tdx_quote_prod(&req_owner) {
            VerifyResponse::Err(e) => assert_eq!(e.code, "MR_OWNER_MISMATCH"),
            VerifyResponse::Ok(_) => panic!("Expected MR_OWNER_MISMATCH"),
        }

        // 5b. Empty allowed_mr_owners rejected with INVALID_POLICY (never skips MR_OWNER check)
        let (coll_empty_owner, _) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        let req_empty_owner = VerifyRequest {
            quote: STANDARD.encode(SAMPLE_QUOTE_V4),
            collateral: coll_empty_owner,
            now_seconds: now_secs,
            expected_report_data: STANDARD.encode(td10.report_data),
            expected_mr_td: hex::encode(td10.mr_td),
            expected_rt_mrs: None,
            allowed_mr_owners: Some(vec![]),
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses.clone(),
        };
        match verify_tdx_quote_prod(&req_empty_owner) {
            VerifyResponse::Err(e) => assert_eq!(e.code, "INVALID_POLICY"),
            VerifyResponse::Ok(_) => panic!("Expected INVALID_POLICY"),
        }

        // 6. Expired CRL (advance now_secs past nextUpdate)
        let (coll_exp, _) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        let req_exp = VerifyRequest {
            quote: STANDARD.encode(SAMPLE_QUOTE_V4),
            collateral: coll_exp,
            now_seconds: now_secs + 365 * 24 * 3600,
            expected_report_data: STANDARD.encode(td10.report_data),
            expected_mr_td: hex::encode(td10.mr_td),
            expected_rt_mrs: None,
            allowed_mr_owners: None,
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses.clone(),
        };
        match verify_tdx_quote_prod(&req_exp) {
            VerifyResponse::Err(e) => assert_eq!(e.code, "EXPIRED_CRL"),
            VerifyResponse::Ok(_) => panic!("Expected EXPIRED_CRL"),
        }

        // 7. MIGRATABLE=1 rejected when reject_migratable=true
        let mig_attrs = (1u64 << 28) | (1u64 << 29); // SEPT_VE_DISABLE=1 | MIGRATABLE=1
        let mig_err = verifier::verify_td_attributes_for_test(mig_attrs.to_le_bytes(), true).unwrap_err();
        assert!(mig_err.contains("TD_MIGRATABLE_REJECTED"));

        // 8. Wrong report_data rejected
        let (coll_rd, _) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        let req_rd = VerifyRequest {
            quote: STANDARD.encode(SAMPLE_QUOTE_V4),
            collateral: coll_rd,
            now_seconds: now_secs,
            expected_report_data: STANDARD.encode([0x55u8; 64]),
            expected_mr_td: hex::encode(td10.mr_td),
            expected_rt_mrs: None,
            allowed_mr_owners: None,
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses.clone(),
        };
        match verify_tdx_quote_prod(&req_rd) {
            VerifyResponse::Err(e) => assert_eq!(e.code, "REPORT_DATA_MISMATCH"),
            VerifyResponse::Ok(_) => panic!("Expected REPORT_DATA_MISMATCH"),
        }

        // 9. Wrong MR_TD rejected
        let (coll_mrtd, _) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        let req_mrtd = VerifyRequest {
            quote: STANDARD.encode(SAMPLE_QUOTE_V4),
            collateral: coll_mrtd,
            now_seconds: now_secs,
            expected_report_data: STANDARD.encode(td10.report_data),
            expected_mr_td: "cd".repeat(48),
            expected_rt_mrs: None,
            allowed_mr_owners: None,
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses.clone(),
        };
        match verify_tdx_quote_prod(&req_mrtd) {
            VerifyResponse::Err(e) => assert_eq!(e.code, "MR_TD_MISMATCH"),
            VerifyResponse::Ok(_) => panic!("Expected MR_TD_MISMATCH"),
        }

        // 10. TCB Info version != 3 rejected
        let (mut coll_v2, _) = collateral_from_sample_json(SAMPLE_COLLATERAL_V4);
        coll_v2.tcb_info = coll_v2.tcb_info.replace("\"version\":3", "\"version\":2");
        let req_v2 = VerifyRequest {
            quote: STANDARD.encode(SAMPLE_QUOTE_V4),
            collateral: coll_v2,
            now_seconds: now_secs,
            expected_report_data: STANDARD.encode(td10.report_data),
            expected_mr_td: hex::encode(td10.mr_td),
            expected_rt_mrs: None,
            allowed_mr_owners: None,
            expected_mr_config_id: None,
            ccel: None,
            require_ccel: false,
            expected_cmdline: "x".to_string(),
            expected_dm_verity_root_hash: "0".repeat(64),
            reject_migratable: true,
            allowed_tcb_statuses: allowed_statuses,
        };
        match verify_tdx_quote_prod(&req_v2) {
            VerifyResponse::Err(e) => assert_eq!(e.code, "INVALID_COLLATERAL"),
            VerifyResponse::Ok(_) => panic!("Expected INVALID_COLLATERAL"),
        }
    }

    #[test]
    fn replays_ccel_and_rejects_tampered_cmdline_or_roothash() {
        let roothash = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
        let cmdline = format!("console=ttyS0 dm-mod.create=verity root=/dev/dm-0 roothash={roothash}");
        let cmd_event = format!("briand-cmdline:{cmdline}");
        let cmd_digest: [u8; 48] = Sha384::digest(cmd_event.as_bytes()).into();
        let fw_digest = [0x42u8; 48];

        let mut ccel = Vec::new();
        ccel.extend_from_slice(&build_ccel_entry(0, EV_NO_ACTION, [0u8; 48], b"SpecID"));
        ccel.extend_from_slice(&build_ccel_entry(1, EV_IPL, fw_digest, b"ovmf"));
        ccel.extend_from_slice(&build_ccel_entry(3, EV_IPL, cmd_digest, cmd_event.as_bytes()));

        let mut rtmrs = [[0u8; 48]; 4];
        extend_rtmr(&mut rtmrs[0], fw_digest);
        extend_rtmr(&mut rtmrs[2], cmd_digest);

        let ok = verify_ccel_and_boot_params(&ccel, &rtmrs, &cmdline, roothash).unwrap();
        assert_eq!(ok.event_count, 3);
        assert_eq!(ok.observed_cmdline, cmdline);
        assert_eq!(ok.observed_dm_verity_root_hash, roothash);

        // Altered cmdline expectation fails closed
        let err_cmd = verify_ccel_and_boot_params(&ccel, &rtmrs, "console=ttyS0 init=/bin/sh", roothash).unwrap_err();
        assert_eq!(err_cmd.code, "CCEL_CMDLINE_MISMATCH");

        // Altered dm-verity root hash fails closed
        let err_rh = verify_ccel_and_boot_params(&ccel, &rtmrs, &cmdline, &"ff".repeat(32)).unwrap_err();
        assert_eq!(err_rh.code, "CCEL_DM_VERITY_MISMATCH");

        // Altered RTMR fails closed
        let mut bad_rtmrs = rtmrs;
        bad_rtmrs[2][0] ^= 0x80;
        let err_rtmr = verify_ccel_and_boot_params(&ccel, &bad_rtmrs, &cmdline, roothash).unwrap_err();
        assert_eq!(err_rtmr.code, "CCEL_RTMR_MISMATCH");

        // Truncated CCEL fails closed
        let err_trunc = verify_ccel_and_boot_params(&ccel[..ccel.len() - 5], &rtmrs, &cmdline, roothash).unwrap_err();
        assert_eq!(err_trunc.code, "CCEL_TRUNCATED");

        // Conflicting cmdline event fails closed
        let evil_event = b"briand-cmdline:console=ttyS0 init=/bin/sh";
        let evil_digest: [u8; 48] = Sha384::digest(evil_event).into();
        let mut ccel_conflict = ccel.clone();
        ccel_conflict.extend_from_slice(&build_ccel_entry(3, EV_IPL, evil_digest, evil_event));
        let mut rtmrs_conflict = rtmrs;
        extend_rtmr(&mut rtmrs_conflict[2], evil_digest);
        let err_conflict =
            verify_ccel_and_boot_params(&ccel_conflict, &rtmrs_conflict, &cmdline, roothash).unwrap_err();
        assert_eq!(err_conflict.code, "CCEL_CMDLINE_CONFLICT");

        // Legacy TCG_PCR_EVENT SpecID header (20 zero bytes + "Spec ID Event03\0") parses cleanly
        let mut legacy_ccel = Vec::new();
        let spec_id_payload = b"Spec ID Event03\0";
        legacy_ccel.extend_from_slice(&0u32.to_le_bytes()); // mr_index = 0
        legacy_ccel.extend_from_slice(&EV_NO_ACTION.to_le_bytes());
        legacy_ccel.extend_from_slice(&[0u8; 20]); // fixed 20-byte zero digest
        legacy_ccel.extend_from_slice(&(spec_id_payload.len() as u32).to_le_bytes());
        legacy_ccel.extend_from_slice(spec_id_payload);
        legacy_ccel.extend_from_slice(&build_ccel_entry(1, EV_IPL, fw_digest, b"ovmf"));
        legacy_ccel.extend_from_slice(&build_ccel_entry(3, EV_IPL, cmd_digest, cmd_event.as_bytes()));
        let legacy_ok = verify_ccel_and_boot_params(&legacy_ccel, &rtmrs, &cmdline, roothash).unwrap();
        assert_eq!(legacy_ok.event_count, 3);
        assert_eq!(legacy_ok.observed_cmdline, cmdline);

        // Legacy header with bogus payload fails closed
        let mut bad_legacy = Vec::new();
        bad_legacy.extend_from_slice(&0u32.to_le_bytes());
        bad_legacy.extend_from_slice(&EV_NO_ACTION.to_le_bytes());
        bad_legacy.extend_from_slice(&[0u8; 20]);
        bad_legacy.extend_from_slice(&8u32.to_le_bytes());
        bad_legacy.extend_from_slice(b"NOTSPEC!");
        let err_hdr = verify_ccel_and_boot_params(&bad_legacy, &rtmrs, &cmdline, roothash).unwrap_err();
        assert_eq!(err_hdr.code, "CCEL_INVALID_HEADER");

        // Tampered GRUB kernel_cmdline payload (digest does not match SHA-384(payload)) fails closed
        let grub_payload = format!("/vmlinuz root=/dev/dm-0 roothash={roothash}");
        let mut grub_event = format!("kernel_cmdline: {grub_payload}").into_bytes();
        grub_event.push(0);
        let bad_grub_digest: [u8; 48] = Sha384::digest(b"/vmlinuz root=/dev/dm-0 init=/bin/sh").into();
        let mut bad_grub_ccel = Vec::new();
        bad_grub_ccel.extend_from_slice(&build_ccel_entry(1, EV_IPL, fw_digest, b"ovmf"));
        bad_grub_ccel.extend_from_slice(&build_ccel_entry(3, EV_IPL, bad_grub_digest, &grub_event));
        let mut bad_grub_rtmrs = [[0u8; 48]; 4];
        extend_rtmr(&mut bad_grub_rtmrs[0], fw_digest);
        extend_rtmr(&mut bad_grub_rtmrs[2], bad_grub_digest);
        let err_grub = verify_ccel_and_boot_params(&bad_grub_ccel, &bad_grub_rtmrs, &grub_payload, roothash).unwrap_err();
        assert_eq!(err_grub.code, "CCEL_CMDLINE_DIGEST_MISMATCH");

        // Malformed kernel_cmdline prefix (missing space after colon) fails closed
        let malformed_grub = format!("kernel_cmdline:{grub_payload}").into_bytes();
        let malformed_digest: [u8; 48] = Sha384::digest(grub_payload.as_bytes()).into();
        let mut malformed_ccel = Vec::new();
        malformed_ccel.extend_from_slice(&build_ccel_entry(3, EV_IPL, malformed_digest, &malformed_grub));
        let mut malformed_rtmrs = [[0u8; 48]; 4];
        extend_rtmr(&mut malformed_rtmrs[2], malformed_digest);
        let err_malformed = verify_ccel_and_boot_params(&malformed_ccel, &malformed_rtmrs, &grub_payload, roothash).unwrap_err();
        assert_eq!(err_malformed.code, "CCEL_CMDLINE_DIGEST_MISMATCH");

        // Valid GRUB kernel_cmdline placed in wrong mr_index (1 instead of 3) is ignored -> CCEL_CMDLINE_MISSING
        let good_grub_digest: [u8; 48] = Sha384::digest(grub_payload.as_bytes()).into();
        let mut wrong_mr_ccel = Vec::new();
        wrong_mr_ccel.extend_from_slice(&build_ccel_entry(1, EV_IPL, good_grub_digest, &grub_event));
        let mut wrong_mr_rtmrs = [[0u8; 48]; 4];
        extend_rtmr(&mut wrong_mr_rtmrs[0], good_grub_digest);
        let err_wrong_mr = verify_ccel_and_boot_params(&wrong_mr_ccel, &wrong_mr_rtmrs, &grub_payload, roothash).unwrap_err();
        assert_eq!(err_wrong_mr.code, "CCEL_CMDLINE_MISSING");

        // Generic unbound EV_IPL event containing roothash= without bound prefix is ignored -> CCEL_CMDLINE_MISSING
        let unbound_event = format!("custom_loader_note roothash={roothash}").into_bytes();
        let unbound_digest: [u8; 48] = Sha384::digest(&unbound_event).into();
        let mut unbound_ccel = Vec::new();
        unbound_ccel.extend_from_slice(&build_ccel_entry(3, EV_IPL, unbound_digest, &unbound_event));
        let mut unbound_rtmrs = [[0u8; 48]; 4];
        extend_rtmr(&mut unbound_rtmrs[2], unbound_digest);
        let err_unbound = verify_ccel_and_boot_params(&unbound_ccel, &unbound_rtmrs, &cmdline, roothash).unwrap_err();
        assert_eq!(err_unbound.code, "CCEL_CMDLINE_MISSING");

        // Valid briand-cmdline: placed in mr_index=4 (RTMR[3]) instead of mr_index=3 (RTMR[2]) is ignored
        let mut briand_cmd_rtmr3_ccel = Vec::new();
        briand_cmd_rtmr3_ccel.extend_from_slice(&build_ccel_entry(4, EV_IPL, cmd_digest, cmd_event.as_bytes()));
        let mut briand_cmd_rtmr3 = [[0u8; 48]; 4];
        extend_rtmr(&mut briand_cmd_rtmr3[3], cmd_digest);
        let err_cmd_rtmr3 =
            verify_ccel_and_boot_params(&briand_cmd_rtmr3_ccel, &briand_cmd_rtmr3, &cmdline, roothash).unwrap_err();
        assert_eq!(err_cmd_rtmr3.code, "CCEL_CMDLINE_MISSING");

        // Valid briand-dm-verity: placed in mr_index=4 (RTMR[3]) instead of mr_index=3 (RTMR[2]) is ignored
        let verity_event = format!("briand-dm-verity:{roothash}");
        let verity_digest: [u8; 48] = Sha384::digest(verity_event.as_bytes()).into();
        // Use a cmdline without roothash so only the mr_index=4 briand-dm-verity event could supply it
        let cmd_no_rh = "console=ttyS0";
        let cmd_no_rh_ev = format!("briand-cmdline:{cmd_no_rh}");
        let cmd_no_rh_digest: [u8; 48] = Sha384::digest(cmd_no_rh_ev.as_bytes()).into();
        let mut briand_verity_only_ccel = Vec::new();
        briand_verity_only_ccel.extend_from_slice(&build_ccel_entry(3, EV_IPL, cmd_no_rh_digest, cmd_no_rh_ev.as_bytes()));
        briand_verity_only_ccel.extend_from_slice(&build_ccel_entry(4, EV_IPL, verity_digest, verity_event.as_bytes()));
        let mut briand_verity_only_rtmrs = [[0u8; 48]; 4];
        extend_rtmr(&mut briand_verity_only_rtmrs[2], cmd_no_rh_digest);
        extend_rtmr(&mut briand_verity_only_rtmrs[3], verity_digest);
        let err_verity_rtmr3 =
            verify_ccel_and_boot_params(&briand_verity_only_ccel, &briand_verity_only_rtmrs, cmd_no_rh, roothash)
                .unwrap_err();
        assert_eq!(err_verity_rtmr3.code, "CCEL_DM_VERITY_MISSING");
    }

    #[test]
    fn replays_real_gcp_tdx_quotes_and_ccel_fixtures() {
        for (label, quote_raw, ccel_raw, meta_json, expected_events) in [
            (
                "sb-off",
                include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gcp/sb-off/quote.bin")).as_slice(),
                include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gcp/sb-off/CCEL.data")).as_slice(),
                include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gcp/sb-off/metadata.redacted.json")),
                112usize,
            ),
            (
                "sb-on-default",
                include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gcp/sb-on-default/quote.bin")).as_slice(),
                include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gcp/sb-on-default/CCEL.data")).as_slice(),
                include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/gcp/sb-on-default/metadata.redacted.json")),
                115usize,
            ),
        ] {
            let meta: Value = serde_json::from_str(meta_json).unwrap();
            let trimmed = verifier::trim_tdx_quote_padding(quote_raw).unwrap();
            assert_eq!(trimmed.len(), 4935, "{label} trimmed quote len");

            // Confirm non-zero trailing garbage after quote length fails closed.
            let mut polluted = quote_raw.to_vec();
            *polluted.last_mut().unwrap() = 0x42;
            assert!(verifier::trim_tdx_quote_padding(&polluted).is_err());

            let mut slice = trimmed;
            let parsed = Quote::decode(&mut slice).unwrap();
            let td10 = parsed.report.as_td10().unwrap();
            assert_eq!(hex::encode(td10.mr_td), meta["mrTd"].as_str().unwrap());
            assert_eq!(hex::encode(td10.mr_owner), meta["mrOwner"].as_str().unwrap());
            assert_eq!(u64::from_le_bytes(td10.td_attributes), 0x1000_0000);
            verifier::verify_td_attributes_for_test(td10.td_attributes, true).unwrap();

            let quoted_rtmrs = [td10.rt_mr0, td10.rt_mr1, td10.rt_mr2, td10.rt_mr3];
            let (state, observed_cmdlines, observed_roothashes) =
                ccel::replay_ccel_internal(ccel_raw, &quoted_rtmrs)
                    .unwrap_or_else(|e| panic!("{label} CCEL replay failed: {}: {}", e.code, e.reason));
            assert_eq!(state.event_count, expected_events, "{label} active event count");
            assert_eq!(observed_cmdlines.len(), 1, "{label} must extract exactly one kernel_cmdline (ignoring grub_cmd)");
            assert!(observed_cmdlines[0].contains("console=ttyS0,115200"), "{label} cmdline: {}", observed_cmdlines[0]);
            assert!(observed_roothashes.is_empty(), "{label} base Ubuntu image has no roothash");

            // Non-verity image must still fail closed when dm-verity root hash is required.
            let err = verify_ccel_and_boot_params(
                ccel_raw,
                &quoted_rtmrs,
                &observed_cmdlines[0],
                &"aa".repeat(32),
            )
            .unwrap_err();
            assert_eq!(err.code, "CCEL_DM_VERITY_MISSING");

            // Non-0xFF byte appended after 0xFF sentinel must fail closed.
            let mut bad_tail = ccel_raw.to_vec();
            *bad_tail.last_mut().unwrap() = 0x01;
            let err_tail = ccel::replay_ccel_internal(&bad_tail, &quoted_rtmrs).unwrap_err();
            assert_eq!(err_tail.code, "CCEL_TRAILING_DATA");
        }
    }
}
