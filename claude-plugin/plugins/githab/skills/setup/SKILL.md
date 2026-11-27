---
name: setup
description: Check and explain the githab connection for this session (server reachability, token, git credentials, MCP server) and fix what can be fixed.
disable-model-invocation: true
---

Diagnose the githab setup and report clearly:

1. `echo $GITHAB_URL` (default https://githab.davebuilds.net), whether `GITHAB_TOKEN` is set (never print it), and `echo $CLAUDE_CODE_REMOTE`.
2. `curl -s -o /dev/null -w '%{http_code}' $GITHAB_URL/healthz` — `000` means the host is blocked: in Claude Code on the web, edit the environment → network access *Limited* (or *Full*) and add the githab host to allowed domains.
3. `githab whoami` — `401` means a missing/invalid token: create one at `$GITHAB_URL/settings/claude` and add `GITHAB_TOKEN=…` to the environment variables (or configure a network secret for the host with header `Authorization`, prefix `Bearer`).
4. `git config --global --get-regexp 'credential\..*githab'` — the plugin configures a credential helper in cloud sessions; locally run `githab clone owner/name` or set `GITHAB_CONFIGURE_GIT=1`.
5. Check that the githab MCP server is connected (tools named `mcp__githab__*`). If not, mention `/mcp` → reconnect after fixing the token.
6. Summarize what works and the exact steps for anything that does not.
