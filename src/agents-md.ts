import type { Env } from "./env";

export const PLUGIN_MARKETPLACE = "witscher/habegit-claude";

/**
 * Public setup guide for coding agents, served at /AGENTS.md (and /agents.md, /llms.txt).
 * Everything here must work without prior access: the only public endpoints it relies on are
 * /healthz, /api/v1/auth/device and /api/v1/auth/device/token.
 */
export function agentsMd(env: Env): string {
  const BASE = env.PUBLIC_URL.replace(/\/+$/, "");
  const HOST = new URL(BASE).host;
  return `# habeGit — setup guide for coding agents

habeGit is a private git forge at ${BASE}: git over HTTPS, issues, kanban board, roadmap, merge requests.
Anyone can browse and clone public repositories without an account. Signing in to the web UI goes through Cloudflare Access; git, the REST API (\`/api/v1\`) and the MCP server (\`/mcp\`) use personal access tokens (\`hbg_…\`).

**You are a coding agent and your user sent you here to connect this machine to habeGit.** Do the steps below in order.
Every step is safe to repeat; skip steps that are already done. Tell the user briefly what you are doing.

Rules:
- The token is a password. Never print it, echo it, log it, commit it or paste it into chat. It lives only in \`~/.config/habegit/token\` (mode 600) and \`~/.config/habegit/gitconfig\`.
- Send the token only to \`${BASE}\`.
- Ask the user before deleting a repository, force-pushing, or making a repository public.

---

## Step 0 — Check what is already set up

\`\`\`bash
curl -fsS -o /dev/null -w 'server: %{http_code}\\n' ${BASE}/healthz
t="$HOME/.config/habegit/token"; [ -s "$t" ] && curl -sS -H "Authorization: Bearer $(cat "$t")" ${BASE}/api/v1/user; echo
\`\`\`

- \`server: 200\` and a JSON object with \`"username"\` → already signed in, go to **Step 2**.
- \`server: 200\` but no token, or \`"error"\` → do **Step 1**.
- \`server: 000\`/\`403\` or a proxy error → the host is blocked. In a Claude Code cloud session see [Cloud sessions](#claude-code-on-the-web-cloud-sessions); otherwise check the network.

## Step 1 — Sign in through the browser

This is a device sign-in, like \`gh auth login\`: you get a short code, the user approves it in the browser (they sign in with Cloudflare Access), you receive a long-lived token.

**1a. Request a code and open the browser** (finishes immediately):

\`\`\`bash
URL=${BASE}
mkdir -p ~/.config/habegit && chmod 700 ~/.config/habegit
resp=$(curl -sS -X POST "$URL/api/v1/auth/device" -H 'content-type: application/json' \\
  -d "{\\"client_name\\":\\"\${HABEGIT_CLIENT:-Claude Code}\\",\\"hostname\\":\\"$(hostname -s 2>/dev/null || hostname)\\",\\"scope\\":\\"write\\"}")
jget() { sed -n "s/.*\\"$1\\":\\"\\([^\\"]*\\)\\".*/\\1/p"; }
code=$(printf '%s' "$resp" | jget user_code); link=$(printf '%s' "$resp" | jget verification_uri_complete)
if [ -z "$code" ]; then echo "could not start the sign-in: \${resp:-no response}"; else
  ( umask 077; printf '%s' "$resp" | jget device_code > ~/.config/habegit/pending )
  echo "CODE: $code"; echo "LINK: $link"
  if [ "\${CLAUDE_CODE_REMOTE:-}" != "true" ] && [ -z "\${SSH_CONNECTION:-}" ]; then
    (open "$link" || xdg-open "$link" || cmd.exe /c start "" "$link") >/dev/null 2>&1 && echo "browser opened"
  fi
fi
\`\`\`

**Now tell the user, in your reply text:** "Please approve code **CODE** in the browser" and show the LINK as a clickable link (if no browser opened — e.g. over SSH or in a cloud session — they open it on any device, a phone works).
The code is valid for 10 minutes. The page shows the same code, the machine name and lets them choose the permission.

**1b. Wait for approval and store the token** (polls every 3 s for up to 10 min — run it with a 10-minute timeout or in the background):

\`\`\`bash
URL=${BASE}
jget() { sed -n "s/.*\\"$1\\":\\"\\([^\\"]*\\)\\".*/\\1/p"; }
dc=$(cat ~/.config/habegit/pending 2>/dev/null); ok=""
[ -n "$dc" ] || echo "no sign-in in progress — run 1a first"
for i in $(seq 1 195); do
  [ -n "$dc" ] || break
  r=$(curl -sS -X POST "$URL/api/v1/auth/device/token" -H 'content-type: application/json' -d "{\\"device_code\\":\\"$dc\\"}")
  tok=$(printf '%s' "$r" | jget access_token)
  if [ -n "$tok" ]; then
    ( umask 077; printf '%s\\n' "$tok" > ~/.config/habegit/token
      printf '[http "%s/"]\\n\\textraHeader = X-Habegit-Token: %s\\n' "$URL" "$tok" > ~/.config/habegit/gitconfig )
    git config --global --get-all include.path 2>/dev/null | grep -qx "$HOME/.config/habegit/gitconfig" \\
      || git config --global --add include.path "$HOME/.config/habegit/gitconfig"
    rm -f ~/.config/habegit/pending; ok=1
    echo "signed in as $(printf '%s' "$r" | jget username) with scope $(printf '%s' "$r" | jget scope)"; break
  fi
  err=$(printf '%s' "$r" | jget error)
  case "$err" in authorization_pending) sleep 3 ;; slow_down) sleep 6 ;; *) echo "sign-in failed: \${err:-$r}"; break ;; esac
done
[ -n "$ok" ] || echo "not signed in — run 1a again"
\`\`\`

\`access_denied\` means the user clicked Deny; \`expired_token\` means start again with 1a.

What this configured: \`~/.config/habegit/token\` (used by the plugin, its CLI and MCP server) and a git include file that sends the token with every request to ${BASE}. Sending it up front matters: public repositories also answer anonymous requests, and their private branches are only visible when the token is sent. No other git settings or credential helpers are changed.

## Step 2 — Install the Claude Code plugin (Claude Code only)

Skip this step if you are not Claude Code. The plugin adds the habeGit MCP tools (issues, board, roadmap, merge requests, code), skills, a \`habegit\` CLI and automatic setup for cloud sessions.

\`\`\`bash
claude plugin marketplace add ${PLUGIN_MARKETPLACE} 2>&1 | tail -1
claude plugin install habegit@habegit 2>&1 | tail -1
\`\`\`

If it was already installed: \`claude plugin marketplace update habegit && claude plugin update habegit@habegit\`.
The plugin reads the token from \`~/.config/habegit/token\`, so nothing else needs configuring.

**Then tell the user:** "Run \`/reload-plugins\` (or restart Claude Code) to load the habeGit tools." The MCP tools are named \`mcp__plugin_habegit_habegit__*\` once loaded. Until then, use the REST API below.

## Step 3 — Create repositories and push

Create a repository (private by default; owner is the signed-in user):

\`\`\`bash
curl -fsS -X POST ${BASE}/api/v1/repos -H "Authorization: Bearer $(cat ~/.config/habegit/token)" -H 'content-type: application/json' \\
  -d '{"name":"my-project","description":"…","visibility":"private","readme":false}'
\`\`\`

The response contains \`clone_url\` (\`${BASE}/git/<owner>/<name>.git\`) and \`web_url\`.
Names: letters, digits, \`-\`, \`_\`, \`.\`. Use \`"readme": true\` for an initial commit, \`"visibility": "public"\` only if the user asked.

Push an existing local project:

\`\`\`bash
git remote add origin ${BASE}/git/<owner>/<name>.git   # use another remote name, e.g. habegit, if origin exists
git push -u origin HEAD
\`\`\`

Pushing to a repository that does not exist yet under your own user creates it (private) — so \`git push\` alone also works.
With the plugin loaded you can also use the \`create_repository\` MCP tool or \`habegit repo create <name>\`.

Clone: \`git clone ${BASE}/git/<owner>/<name>.git\` — no extra flags, the git include file authenticates.

## Everyday use

| Task | How |
| --- | --- |
| Open a merge request while pushing | \`git push -o mr.create -o mr.target=main -o mr.title="…" -o mr.description="Closes #12" origin HEAD\` |
| Close issues automatically | \`Fixes #N\` in a commit on the default branch, or \`Closes #N\` in a merge request description |
| Private branches in a public repo | \`PATCH /api/v1/repos/<o>/<r>\` with \`{"private_branches":["wip/*","secret-*"]}\` — hidden from everyone without read access |
| Issues | \`GET/POST /api/v1/repos/<o>/<r>/issues\`, \`PATCH …/issues/<n>\` (\`status\`: backlog, todo, in_progress, in_review, done) |
| Merge requests | \`GET/POST /api/v1/repos/<o>/<r>/merge_requests\`, \`POST …/merge_requests/<n>/merge\` (\`method\`: merge, squash, ff) |
| Roadmap | \`GET /api/v1/repos/<o>/<r>/roadmap\`, milestones via \`…/milestones\` |
| Import from GitHub | \`POST /api/v1/repos/import\` with \`{"url":"https://github.com/o/r.git","issues":true}\` |
| Who am I | \`GET /api/v1/user\` |

All API calls: \`Authorization: Bearer <token>\` (or header \`X-Habegit-Token\`), JSON bodies.
MCP server for any agent: \`${BASE}/mcp\` (streamable HTTP, same header).

## Claude Code on the web (cloud sessions)

Claude Code cloud sessions run in a fresh VM each time. Differences:

1. **Network.** The environment must allow \`${HOST}\`. If Step 0 shows \`000\`/\`403\`, tell the user: "Edit this cloud environment on claude.ai (Claude Code → environment settings → network access) and add \`${HOST}\` to the allowed domains, then start a new session." You cannot change this yourself.
2. **No browser.** Step 1 works, but the user opens the LINK on their own device. Show it prominently.
3. **The token is lost when the session ends.** For a permanent setup, tell the user to add an environment variable \`HABEGIT_TOKEN\` (create one at ${BASE}/settings/claude) and optionally \`HABEGIT_REPOS=owner/repo,owner/other\` to the cloud environment. With the plugin installed, sessions then configure git and clone those repositories into \`~/habegit/\` automatically.
4. **Plugin.** Cloud sessions load plugins from the user's claude.ai settings (claude.ai/customize/plugins → add marketplace \`${PLUGIN_MARKETPLACE}\`), or from the project's \`.claude/settings.json\`:

   \`\`\`json
   {
     "extraKnownMarketplaces": { "habegit": { "source": { "source": "github", "repo": "${PLUGIN_MARKETPLACE}" } } },
     "enabledPlugins": { "habegit@habegit": true }
   }
   \`\`\`

5. Cloud sessions start from GitHub repositories only; habeGit repositories are cloned into the session by the plugin (\`HABEGIT_REPOS\`) or by you with \`git clone\`.

## Sign out / troubleshooting

- Revoke this machine's token: \`curl -X DELETE ${BASE}/api/v1/user/token -H "Authorization: Bearer $(cat ~/.config/habegit/token)" && rm -f ~/.config/habegit/token ~/.config/habegit/gitconfig\`. All tokens: ${BASE}/settings/tokens.
- \`401 invalid or expired token\` → the token was revoked: repeat Step 1.
- Private branches missing after clone → \`git config --global --get-all include.path\` must list \`~/.config/habegit/gitconfig\`.
- Pushes are limited to about 500 MB per push; Git LFS and SSH are not supported.
`;
}
