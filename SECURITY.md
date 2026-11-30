# Security Policy

Briand is designed so that your personal records, keys, and memories stay under the control of your Enbox Wallet. Security and privacy reports are treated with top priority.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Instead, report vulnerabilities privately via [GitHub Security Advisories](https://github.com/briand-app/briand/security/advisories/new).

Please include:
- A clear description of the vulnerability and affected package (`@briand/web`, `@briand/enclave`, `@briand/shared`, `@briand/microapp-runtime`, or `@briand/verifier`).
- Steps to reproduce or a minimal proof of concept.
- Potential impact on confidentiality, integrity, or tenant isolation.

We aim to acknowledge reports within 48 hours and coordinate a fix and disclosure timeline with you.

## Scope & Trust Boundaries

The highest-priority findings include:
- Bypass of Enbox DWN grant verification, revocation checks, or workspace management authorization.
- Cross-tenant data exposure, sandbox escapes (`bwrap` / `seccomp-bpf` / micro-app iframe/worker bridge), or SSRF (`egress-guard`).
- Leakage of private keys, wallet delegates, bearer tokens, or plaintext user records outside the browser/enclave trust boundary.
- Attestation verification bypasses or signature forgery in `@briand/shared` / `@briand/verifier`.
