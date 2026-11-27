#!/usr/bin/env bash
# githab SessionStart hook
# - cloud sessions (CLAUDE_CODE_REMOTE=true) or GITHAB_CONFIGURE_GIT=1: configures git for githab
#   and clones/updates the repositories listed in GITHAB_REPOS
# - always: adds the githab CLI to PATH and gives Claude context about githab
set -u
ROOT="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
URL="${GITHAB_URL:-https://githab.davebuilds.net}"
URL="${URL%/}"
HOST="${URL#*://}"; HOST="${HOST%%/*}"
TOKEN="${GITHAB_TOKEN:-${GITHAB_PAT:-}}"
if [ -z "$TOKEN" ] && [ -r "$HOME/.config/githab/token" ]; then TOKEN="$(tr -d '[:space:]' < "$HOME/.config/githab/token")"; fi
REMOTE="${CLAUDE_CODE_REMOTE:-false}"
CLONE_DIR="${GITHAB_CLONE_DIR:-$HOME/githab}"
CONFIGURE=0
if [ "$REMOTE" = "true" ] || [ "${GITHAB_CONFIGURE_GIT:-0}" = "1" ]; then CONFIGURE=1; fi

# Persist the token for the MCP headers helper (which can't see *_TOKEN variables) in cloud sessions.
if [ "$REMOTE" = "true" ] && [ -n "${GITHAB_TOKEN:-${GITHAB_PAT:-}}" ]; then
  mkdir -p "$HOME/.config/githab" && ( umask 077; printf '%s\n' "${GITHAB_TOKEN:-${GITHAB_PAT:-}}" > "$HOME/.config/githab/token" )
fi

# Make the CLI available to Bash tool calls.
if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
  {
    echo "export PATH=\"$ROOT/bin:\$PATH\""
    echo "export GITHAB_URL=\"$URL\""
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
    notes+=("githab at $URL is NOT reachable from this environment. In a Claude Code cloud environment add '$HOST' to the allowed domains (network access: Limited or Full).")
  elif [ -n "$TOKEN" ]; then
    notes+=("githab rejected the configured token (GITHAB_TOKEN). Create a new one at $URL/settings/tokens.")
  else
    notes+=("No githab token configured. Set GITHAB_TOKEN in the environment (or a network secret for $HOST with 'Authorization: Bearer <token>'). Only public repositories are available.")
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
    git config --global "credential.$URL.helper" "" 2>/dev/null
    git config --global --add "credential.$URL.helper" "!\"$ROOT/scripts/git-credential-githab.sh\"" 2>/dev/null
    git config --global "credential.$URL.useHttpPath" false 2>/dev/null
    # Send the token proactively: git only answers auth challenges, and anonymous access to a public
    # repository succeeds, which would hide private branches. A custom header leaves Authorization
    # free for a network secret.
    git config --global --replace-all "http.$URL/.extraHeader" "X-Githab-Token: $TOKEN" 2>/dev/null
  fi
  if [ -z "$(git config --global user.name 2>/dev/null)" ]; then git config --global user.name "${GITHAB_GIT_NAME:-${DNAME:-${USERNAME:-Claude}}}"; fi
  if [ -z "$(git config --global user.email 2>/dev/null)" ]; then git config --global user.email "${GITHAB_GIT_EMAIL:-${EMAIL:-claude@users.githab}}"; fi
  if [ -n "${GITHAB_REPOS:-}" ]; then
    mkdir -p "$CLONE_DIR"
    for spec in $(echo "$GITHAB_REPOS" | tr ',' ' '); do
      repo="${spec%@*}"; branch=""
      [ "$spec" != "$repo" ] && branch="${spec#*@}"
      case "$repo" in */*) ;; *) notes+=("GITHAB_REPOS entry '$spec' is not owner/name — skipped."); continue;; esac
      dest="$CLONE_DIR/$repo"
      if [ -d "$dest/.git" ]; then
        git -C "$dest" fetch --quiet --prune origin 2>/dev/null && cloned+=("$repo → $dest (updated)") || notes+=("git fetch failed for $repo")
      else
        mkdir -p "$(dirname "$dest")"
        if git clone --quiet ${branch:+--branch "$branch"} "$URL/git/$repo.git" "$dest" 2>/tmp/githab-clone.err; then
          cloned+=("$repo → $dest${branch:+ (branch $branch)}")
        else
          notes+=("Cloning $repo failed: $(tail -1 /tmp/githab-clone.err 2>/dev/null)")
        fi
      fi
    done
  fi
fi

# Repo of the current project, if its origin points at githab
proj_repo=""
if command -v git >/dev/null 2>&1; then
  origin="$(git -C "${CLAUDE_PROJECT_DIR:-.}" remote get-url origin 2>/dev/null || true)"
  case "$origin" in *"$HOST"/git/*) proj_repo="$(echo "$origin" | sed -E 's#.*/git/([^/]+/[^/]+)$#\1#; s#\.git$##')";; esac
fi

ctx="## githab
githab is the user's self-hosted git forge at $URL (git over HTTPS, issues, kanban board, roadmap/milestones, merge requests).
- Auth: $AUTH$( [ -n "$USERNAME" ] && echo " (signed in as $USERNAME)")
- Clone URL pattern: $URL/git/<owner>/<repo>.git — repos are named owner/repo.
- Prefer the githab MCP tools (mcp__githab__*) for issues, merge requests, roadmap and reading code; the \`githab\` CLI (run \`githab help\`) is a fallback.
- To open a merge request from a pushed branch: \`git push -o mr.create -o mr.target=<branch> -o mr.title=\"...\" -o mr.description=\"Closes #<n>\" origin HEAD\` (or the create_merge_request tool).
- 'Fixes #N' in a commit on the default branch, or 'Closes #N' in a merge request description, closes the issue when it lands.
- Board statuses: backlog, todo, in_progress, in_review, done. Move an issue to in_progress when starting and in_review when its MR is open."
[ -n "$proj_repo" ] && ctx="$ctx
- The current project is githab repository **$proj_repo**."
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
