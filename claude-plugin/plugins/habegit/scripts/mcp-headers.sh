#!/usr/bin/env bash
# Dynamic headers for the habegit MCP server.
# Claude Code strips credential-like variables (e.g. *_TOKEN) from a plugin helper's environment,
# so the token is read from ~/.config/habegit/token (written by the SessionStart hook in cloud
# sessions, or by you locally). Without the file the static header from $HABEGIT_TOKEN is used,
# and with neither, a network secret (proxy-injected Authorization header) can authenticate.
f="$HOME/.config/habegit/token"
if [ -r "$f" ]; then
  tok="$(tr -d '[:space:]' < "$f")"
  if [ -n "$tok" ]; then printf '{"X-Habegit-Token":"%s"}\n' "$tok"; exit 0; fi
fi
printf '{}\n'
