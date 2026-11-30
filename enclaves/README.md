# Briand Enclaves (Reproducible Nix UKIs)

This directory will hold the shared deterministic Nix Unified Kernel Image (UKI) build definitions for Briand's Intel TDX Confidential VM roles:

- `user-worker` — single-tenant per-user runtime (`@briand/enclave`, RAM-only `tmpfs`, Ring A `enclave-init` `RTMR[3]` claim lock, Ring C `bwrap` + `seccomp-bpf` allowlist)
- `quorum-node` — 2-of-3 Threshold Attestation Key Quorum node
- `mcp-ingress` — attested `mcp.briand.app` TLS 1.3 + OAuth 2.1 + OHTTP Gateway
- `egress-gateway` — attested RFC 9458 OHTTP web search & fetch egress gateway

Every production UKI is built reproducibly from this repository and published with its `RTMR[1..2]` and `dm-verity` root hashes to Sigstore Rekor before activation.
