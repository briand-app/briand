# Briand Claude Code Plugin & Opt-In Memory Hooks (`@briand/hooks`)

Connects Claude Code to [Briand](https://briand.app) on Enbox with:

- **Agent Skill (`skills/briand/SKILL.md`)** teaching Claude when to recall memories, propose durable context, save structured records via `protocol_list` -> `record_prepare`, and follow `approvalUrl` links.
- **Opt-in automatic memory hooks (`hooks/hooks.json`)** for `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, and `SessionEnd`.

## Setup

Automatic hooks are **off by default**.

```bash
# 1. Sign in via OAuth 2.1 PKCE against Briand's remote MCP server
briand-hooks login

# 2. Explicitly enable automatic memory hooks for this machine
briand-hooks enable

# Check status or disable anytime
briand-hooks status
briand-hooks disable
```

To load as a local Claude Code plugin:

```bash
claude --plugin-dir ./plugins/claude-code
```
