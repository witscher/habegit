#!/usr/bin/env bash
# git credential helper for githab: answers "get" with the personal access token.
[ "$1" = "get" ] || exit 0
tok="${GITHAB_TOKEN:-${GITHAB_PAT:-}}"
if [ -z "$tok" ] && [ -r "$HOME/.config/githab/token" ]; then tok="$(tr -d '[:space:]' < "$HOME/.config/githab/token")"; fi
[ -n "$tok" ] || exit 0
echo "username=githab-token"
echo "password=$tok"
