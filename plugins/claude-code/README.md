# Briand Claude Code Plugin & Opt-In Memory Hooks (`@briand/hooks`)

Connects Claude Code to [Briand](https://private.briand.app) on Enbox with:

- **Remote MCP server (`.mcp.json`)** pointing to `https://private-mcp.briand.app/mcp`.
- **Agent Skill (`skills/briand/SKILL.md`)** teaching Claude when to recall memories, propose durable context, save structured records via `protocol_list` -> `record_prepare`, and follow `approvalUrl` links.
- **Opt-in automatic memory hooks (`hooks/hooks.json`)** for `SessionStart`, `UserPromptSubmit`, `Stop`, `PreCompact`, and `SessionEnd` (user-authored text only).

## Install First

Install the plugin or CLI before signing in:

```bash
# Option A: Install CLI globally from the package
npm install -g @briand/hooks

# Option B: Add the marketplace & plugin in Claude Code
/plugin marketplace add briand-app/briand
/plugin install briand@briand-marketplace

# Option C: Load directly from a local checkout
claude --plugin-dir ./plugins/claude-code
```

### Avoiding Duplicate MCP Servers

This plugin registers `https://private-mcp.briand.app/mcp` via `.mcp.json` under the server name `briand`. If you previously added `https://private-mcp.briand.app/mcp` manually (for example with `claude mcp add`), remove the duplicate manual entry (`claude mcp remove briand`) so tools are not advertised twice.

## Sign In & Enable (Opt-In)

Automatic hooks are **off by default** and never open an interactive login on their own.

```bash
# 1. Sign in via OAuth 2.1 PKCE against Briand's remote MCP server
briand-hooks login

# 2. Explicitly enable automatic memory hooks for this machine
briand-hooks enable

# Inspect recall/capture readiness and queued proposal count
briand-hooks status

# Deliver any queued proposals or resume paused transcript reads
briand-hooks flush

# Disable or sign out anytime
briand-hooks disable
briand-hooks logout
```

`memory:propose` is checked by default during OAuth consent (under the Recommended preset) so Briand can queue user-authored facts, preferences, decisions, and constraints for your review; uncheck it or pick Read only when signing in if you prefer recall-only use.
