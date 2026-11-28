---
name: setup
description: Connect this machine or cloud session to habeGit, or diagnose the connection — browser sign-in (device code), git credentials, MCP server, network allowlist. Use when the user asks to sign in to / set up / connect habeGit, or when habeGit calls fail with 401 or the host is unreachable.
---

Full public guide: `$HABEGIT_URL/AGENTS.md` (default https://habegit.davebuilds.net/AGENTS.md).

1. Run `habegit status`. It shows reachability, where the token comes from, the signed-in user and the git configuration. Never print the token itself.
2. **Host unreachable** (`reach FAILED`): in a Claude Code cloud session (`CLAUDE_CODE_REMOTE=true`) the environment's network allowlist must contain the habeGit host — ask the user to add it in the environment settings on claude.ai and start a new session. You cannot change that.
3. **No token or token rejected** → sign in:
   - Run `habegit login --start`. It prints `CODE:` and `LINK:` and opens the browser locally.
   - Tell the user in your reply: "Please approve code **CODE** in the browser: LINK". In a cloud session or over SSH no browser opens — the user opens the link on any device.
   - Run `habegit login --wait` with a 10-minute timeout (Bash `timeout: 600000`). It stores the token in `~/.config/habegit/token` and configures git via `~/.config/habegit/gitconfig`.
   - In a cloud session that token only lives for this session. For permanent access the user adds `HABEGIT_TOKEN` (from `$HABEGIT_URL/settings/claude`) and optionally `HABEGIT_REPOS=owner/repo,…` to the cloud environment's variables.
4. **MCP tools missing** (`mcp__plugin_habegit_habegit__*`): after signing in, the user runs `/reload-plugins` (or `/mcp` → reconnect habeGit).
5. Summarize what works and give the exact remaining step for anything that does not.
