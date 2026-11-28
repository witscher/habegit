#!/usr/bin/env bash
# git credential helper for habegit: answers "get" with the personal access token.
[ "$1" = "get" ] || exit 0
tok="${HABEGIT_TOKEN:-${HABEGIT_PAT:-}}"
if [ -z "$tok" ] && [ -r "$HOME/.config/habegit/token" ]; then tok="$(tr -d '[:space:]' < "$HOME/.config/habegit/token")"; fi
[ -n "$tok" ] || exit 0
echo "username=habegit-token"
echo "password=$tok"
