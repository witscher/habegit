#!/usr/bin/env bash
# habegit SessionStart hook
# - cloud sessions (CLAUDE_CODE_REMOTE=true) or HABEGIT_CONFIGURE_GIT=1: configures git for habegit
#   and clones/updates the repositories listed in HABEGIT_REPOS
# - always: adds the habegit CLI to PATH and gives Claude context about habegit
set -u
ROOT="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
URL="${HABEGIT_URL:-https://habegit.davebuilds.net}"
URL="${URL%/}"
HOST="${URL#*://}"; HOST="${HOST%%/*}"
TOKEN="${HABEGIT_TOKEN:-${HABEGIT_PAT:-}}"
if [ -z "$TOKEN" ] && [ -r "$HOME/.config/habegit/token" ]; then TOKEN="$(tr -d '[:space:]' < "$HOME/.config/habegit/token")"; fi
REMOTE="${CLAUDE_CODE_REMOTE:-false}"
CLONE_DIR="${HABEGIT_CLONE_DIR:-$HOME/habegit}"
CONFIGURE=0
if [ "$REMOTE" = "true" ] || [ "${HABEGIT_CONFIGURE_GIT:-0}" = "1" ]; then CONFIGURE=1; fi

CONF="$HOME/.config/habegit"
# Cloud sessions: persist an environment token for the MCP headers helper (which can't see *_TOKEN
# variables) and the CLI.
if [ "$REMOTE" = "true" ] && [ -n "${HABEGIT_TOKEN:-${HABEGIT_PAT:-}}" ]; then
  mkdir -p "$CONF" && chmod 700 "$CONF" && ( umask 077; printf '%s\n' "${HABEGIT_TOKEN:-${HABEGIT_PAT:-}}" > "$CONF/token" )
fi

# Make the CLI available to Bash tool calls.
if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
  {
    echo "export PATH=\"$ROOT/bin:\$PATH\""
    echo "export HABEGIT_URL=\"$URL\""
  } >> "$CLAUDE_ENV_FILE"
fi

notes=()
api_get() { # $1 = path
  if [ -n "$TOKEN" ]; then
    curl -fsS --max-time 15 -H "Authorization: Bearer $TOKEN" "$URL/api/v1$1" 2>/dev/null
  else
    curl -fsS --max-time 15 "$URL/api/v1$1" 2>/dev/null
  fi
}

ME_JSON="$(api_get /user || true)"
AUTH="none"
if [ -n "$ME_JSON" ]; then
  AUTH=$([ -n "$TOKEN" ] && echo "token" || echo "network-secret")
else
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$URL/healthz" 2>/dev/null || echo 000)
  if [ "$code" = "000" ]; then
    notes+=("habeGit at $URL is NOT reachable from this environment. In a Claude Code cloud session, ask the user to add '$HOST' to the allowed domains of the cloud environment (environment settings → network access) and start a new session.")
  elif [ -n "$TOKEN" ]; then
    notes+=("habeGit rejected the configured token (it was revoked or expired). Sign in again: run \`habegit login --start\`, show the user the CODE and LINK, then run \`habegit login --wait\` (up to 10 min).")
  else
    if [ "$REMOTE" = "true" ]; then
      notes+=("Not signed in to habeGit. To sign in for this session run \`habegit login --start\`, show the user the CODE and LINK (they open it on their own device), then \`habegit login --wait\`. For permanent access the user adds HABEGIT_TOKEN (from $URL/settings/claude) to the cloud environment's variables.")
    else
      notes+=("Not signed in to habeGit. When the user wants to use habeGit, run \`habegit login --start\` (opens the browser), tell the user the CODE, then run \`habegit login --wait\` with a 10-minute timeout.")
    fi
  fi
fi
json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s)[process.argv[1]];process.stdout.write(v==null?"":String(v))}catch{}})' "$1"; }
USERNAME=""; EMAIL=""; DNAME=""
if [ -n "$ME_JSON" ] && command -v node >/dev/null 2>&1; then
  USERNAME="$(printf '%s' "$ME_JSON" | json_field username)"
  EMAIL="$(printf '%s' "$ME_JSON" | json_field email)"
  DNAME="$(printf '%s' "$ME_JSON" | json_field display_name)"
fi

cloned=()
if [ "$CONFIGURE" = "1" ] && command -v git >/dev/null 2>&1; then
  if [ -n "$TOKEN" ]; then
    # Send the token with every request to habeGit via an include file: git only answers auth
    # challenges, and public repositories also answer anonymously, which would hide private branches.
    # A custom header leaves Authorization free for a network secret.
    mkdir -p "$CONF" && chmod 700 "$CONF"
    ( umask 077; printf '[http "%s/"]\n\textraHeader = X-Habegit-Token: %s\n' "$URL" "$TOKEN" > "$CONF/gitconfig" )
    git config --global --get-all include.path 2>/dev/null | grep -qx "$CONF/gitconfig" || git config --global --add include.path "$CONF/gitconfig"
  fi
  if [ -z "$(git config --global user.name 2>/dev/null)" ]; then git config --global user.name "${HABEGIT_GIT_NAME:-${DNAME:-${USERNAME:-Claude}}}"; fi
  if [ -z "$(git config --global user.email 2>/dev/null)" ]; then git config --global user.email "${HABEGIT_GIT_EMAIL:-${EMAIL:-claude@users.noreply.habegit}}"; fi
  if [ -n "${HABEGIT_REPOS:-}" ]; then
    mkdir -p "$CLONE_DIR"
    for spec in $(echo "$HABEGIT_REPOS" | tr ',' ' '); do
      repo="${spec%@*}"; branch=""
      [ "$spec" != "$repo" ] && branch="${spec#*@}"
      case "$repo" in */*) ;; *) notes+=("HABEGIT_REPOS entry '$spec' is not owner/name — skipped."); continue;; esac
      dest="$CLONE_DIR/$repo"
      if [ -d "$dest/.git" ]; then
        git -C "$dest" fetch --quiet --prune origin 2>/dev/null && cloned+=("$repo → $dest (updated)") || notes+=("git fetch failed for $repo")
      else
        mkdir -p "$(dirname "$dest")"
        if git clone --quiet ${branch:+--branch "$branch"} "$URL/git/$repo.git" "$dest" 2>/tmp/habegit-clone.err; then
          cloned+=("$repo → $dest${branch:+ (branch $branch)}")
        else
          notes+=("Cloning $repo failed: $(tail -1 /tmp/habegit-clone.err 2>/dev/null)")
        fi
      fi
    done
  fi
fi

# Repo of the current project, if its origin points at habegit
proj_repo=""
if command -v git >/dev/null 2>&1; then
  origin="$(git -C "${CLAUDE_PROJECT_DIR:-.}" remote get-url origin 2>/dev/null || true)"
  case "$origin" in *"$HOST"/git/*) proj_repo="$(echo "$origin" | sed -E 's#.*/git/([^/]+/[^/]+)$#\1#; s#\.git$##')";; esac
fi

ctx="## habeGit
habeGit is the user's self-hosted git forge at $URL (git over HTTPS, issues, kanban board, roadmap/milestones, merge requests).
- Auth: $AUTH$( [ -n "$USERNAME" ] && echo " (signed in as $USERNAME)")
- Clone URL pattern: $URL/git/<owner>/<repo>.git — repos are named owner/repo.
- Prefer the habeGit MCP tools (mcp__plugin_habegit_habegit__*) for repositories, issues, merge requests, roadmap and reading code; the \`habegit\` CLI (run \`habegit help\`) is a fallback. Create repositories with the create_repository tool, \`habegit repo create <name>\`, or just \`git push\` to a new URL under your user.
- Setup guide (sign-in, plugin, cloud sessions): $URL/AGENTS.md
- To open a merge request from a pushed branch: \`git push -o mr.create -o mr.target=<branch> -o mr.title=\"...\" -o mr.description=\"Closes #<n>\" origin HEAD\` (or the create_merge_request tool).
- 'Fixes #N' in a commit on the default branch, or 'Closes #N' in a merge request description, closes the issue when it lands.
- Board statuses: backlog, todo, in_progress, in_review, done. Move an issue to in_progress when starting and in_review when its MR is open."
[ -n "$proj_repo" ] && ctx="$ctx
- The current project is habeGit repository **$proj_repo**."
if [ ${#cloned[@]} -gt 0 ]; then
  ctx="$ctx
- Repositories cloned for this session:"
  for x in "${cloned[@]}"; do ctx="$ctx
  - $x"; done
fi
if [ ${#notes[@]} -gt 0 ]; then
  ctx="$ctx
- Setup notes:"
  for x in "${notes[@]}"; do ctx="$ctx
  - $x"; done
fi

if command -v node >/dev/null 2>&1; then
  node -e 'process.stdout.write(JSON.stringify({hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:process.argv[1]}}))' "$ctx"
else
  printf '%s\n' "$ctx"
fi
exit 0
