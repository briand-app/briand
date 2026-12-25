# Security Policy

## Reporting a Vulnerability

Do not open public GitHub issues for security vulnerabilities.

Report vulnerabilities privately using [GitHub Security Advisories](https://github.com/briand-app/briand/security/advisories/new). Include:

- The affected package (`@briand/web`, `@briand/server`, `@briand/shared`, `@briand/microapp-runtime`, or `@briand/modules`).
- Steps to reproduce or a minimal proof of concept.
- Expected impact on confidentiality, integrity, or tenant isolation.

We aim to acknowledge reports within 48 hours and coordinate disclosure once a fix is verified.

## High-Priority Areas

- Bypass of Enbox DWN grant verification, revocation checks, or workspace management authorization.
- Cross-tenant data exposure, sandbox escapes (air-gapped builder container, Node `--permission` code runner, micro-app iframe/worker bridge), or SSRF (`egress-guard`).
- Leakage of private keys, wallet delegates, bearer tokens, or user records across trust boundaries.
- OAuth 2.1 / MCP token forgery, replay, or scope escalation.
