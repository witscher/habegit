#!/usr/bin/env bash
# Emits the Authorization header for the githab MCP server.
# Token sources (first wins): $GITHAB_TOKEN, $GITHAB_PAT, ~/.config/githab/token.
# With no token, emits {} so a network secret (proxy-injected Authorization) can be used instead.
tok="${GITHAB_TOKEN:-${GITHAB_PAT:-}}"
if [ -z "$tok" ] && [ -r "$HOME/.config/githab/token" ]; then tok="$(tr -d '[:space:]' < "$HOME/.config/githab/token")"; fi
if [ -n "$tok" ]; then
  printf '{"Authorization":"Bearer %s"}\n' "$tok"
else
  printf '{}\n'
fi
