# `@briand/verifier`

Independent offline verification tooling for Briand's hardware-attested enclaves and deterministic web releases.

## Planned Scope

- Offline Intel TDX quote verification (`MRTD`, `RTMR[0..3]`, `TDATTRIBUTES`, bundled Intel PCS `TCB Info v3` + `QE Identity` + `PCK CRL`, ACPI `CCEL` event replay)
- Offline Sigstore Rekor inclusion proof verification for reproducible Unified Kernel Images (UKIs) and `briand.app` static asset manifests
- Standalone CLI (`verify-web-release`) and companion Web Verifier Browser Extension
