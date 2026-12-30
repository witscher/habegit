# habeGit

A GitHub/GitLab-style git forge that runs entirely on Cloudflare — live at **https://habegit.davebuilds.net**.

- **Git over HTTPS** (smart HTTP protocol v2 and v0/v1): clone, fetch, push, shallow/deepen/unshallow, partial clone (`--filter=blob:none`), tags, atomic pushes, push options.
- **Public web UI, sign-in via Cloudflare Access** — anyone can browse public repositories; signing in (only `/login` is behind Access) unlocks private repositories and all write actions. Code browser with syntax highlighting, README rendering, blame-free history, commit/compare diffs, branches/tags, code search, file finder (`t`), tar.gz archives, in-browser editing/uploading.
- **Personal access tokens** (long-lived, optional expiry, read/write/admin scope, optional per-repo restriction) for git, the REST API and MCP.
- **Public and private repositories**; public repos can have **private branches** (glob patterns) that are invisible to non-collaborators everywhere: ref advertisement, fetch-by-SHA, web UI, API, merge requests.
- **Issue tracker**: labels, milestones, assignees, priorities, start/due dates, estimates, Markdown with `#123`/`!12`/`@user` links, timelines, auto-close via `Fixes #N` / `Closes #N`.
- **Kanban board** (backlog → todo → in progress → in review → done, drag & drop) and a **roadmap** (Gantt timeline of milestones and scheduled issues, per repo and across all repos).
- **Merge requests**: compare, commits, diff with inline review comments, 3-way merge (merge commit / squash / fast-forward) with conflict detection, drafts, retargeting, "merged by push" detection, `git push -o mr.create`.
- **Branch protection** (no force-push / no deletion / require MR), collaborators (read/write/admin), webhooks (HMAC-signed, delivery log), **push mirroring** to GitHub, **GitHub import** (all refs + issues, comments, labels, milestones).
- **REST API** (`/api/v1`) and **MCP server** (`/mcp`, streamable HTTP, 31 tools).
- **Agent onboarding**: a public [`/AGENTS.md`](https://habegit.davebuilds.net/AGENTS.md) tells any coding agent how to sign in (browser device-code flow behind Access), configure git, install the Claude Code plugin and create repositories.
- **Claude Code plugin** in [`claude-plugin/`](claude-plugin/), published as the marketplace [`witscher/habegit-claude`](https://github.com/witscher/habegit-claude), for local and cloud sessions.

## Architecture

```
Browser ──────────┐ (Access only on /login) ┌─ D1 (users, repos, tokens, issues, MRs, webhooks, activity)
git / API / MCP ──┼─> Worker (Hono) ────────┼─ Durable Object per repository (SQLite):
anonymous ────────┘     │                   │    git objects (zlib), commit index, refs, HEAD
                        │                   ├─ R2: objects > 4 MB
                        └─ Queue habegit-events → webhooks, MR sync, issue auto-close, mirror push, imports
```

- `src/git/` — the git implementation: pkt-line, streaming packfile reader (ofs/ref deltas, thin packs), pack writer, protocol v2/v0 upload-pack, receive-pack, generation numbers, merge-base, revision walking, shallow logic, tree diff, 3-way merge (diff3), tar.gz archives, git HTTP client (import / push mirror).
- `src/git/store.ts` — `RepoStore` Durable Object: one SQLite database per repository (up to 10 GB), RPC methods used by the UI/API.
- `src/routes/git.ts` — `/git/<owner>/<repo>.git/*` auth + forwarding; push-to-create.
- `src/api/`, `src/mcp/`, `src/ui/` — REST API, MCP server (reuses the API internally), server-rendered UI (Hono JSX) + `public/static/app.js`.
- `src/lib/auth.ts` — Access JWT verification (`Cf-Access-Jwt-Assertion` header or `CF_Authorization` cookie, RS256 against the team certs), token auth (Basic or Bearer, hashed with SHA-256), permission levels.

### Access configuration (already set up)

| Access application | Destinations | Policy |
| --- | --- | --- |
| `habeGit` | `habegit.davebuilds.net/login`, `habegit.davebuilds.net/login/*` | `David_at_heidt.biz allow`, `claude-mbpro access` (service token acts as the first admin) |

Everything else is public; the Worker decides per request. Signing in at `/login?next=…` sets the Access cookie (`CF_Authorization`) for the whole host; the Worker verifies that JWT on every request (`ACCESS_AUD` = the app's AUD), so signed-in browsers see private repositories and can write, while visitors only see public content. Pages that need an account redirect to `/login`. The device approval page lives at `/login/device`, so it is always behind Access. To add people: extend the Access policy; users are created on first sign-in, admins can promote them under `/admin`, repo owners add them as collaborators.

## Connecting a coding agent

Tell the agent: *"Set up habeGit from https://habegit.davebuilds.net/AGENTS.md"*. The guide walks it through:

1. `POST /api/v1/auth/device` → a code like `BCDF-GHJK` and a link to `/login/device?code=…`, which it opens in your browser.
2. You sign in through Access, check the code and machine name, pick the permission and approve.
3. The agent polls `POST /api/v1/auth/device/token` and receives a token (issued exactly once, never stored server-side in plain text). It writes `~/.config/habegit/token` and `~/.config/habegit/gitconfig` (an include that sends `X-Habegit-Token` to habeGit, so private branches are visible) — nothing else in your git config changes.
4. Claude Code additionally installs the plugin (`claude plugin marketplace add witscher/habegit-claude && claude plugin install habegit@habegit`); then `/reload-plugins`.

Codes expire after 10 minutes and are single-use; tokens from device sign-in are labelled *device login* under Settings → Access tokens. The plugin CLI does the same with `habegit login` (agents: `habegit login --start`, then `habegit login --wait`).

## Usage

```bash
# token: https://habegit.davebuilds.net/settings/tokens
git clone https://habegit.davebuilds.net/git/david/<repo>.git        # username: anything, password: hbg_… token
git push https://habegit.davebuilds.net/git/david/new-repo.git main  # creates a private repo on first push
git push -o mr.create -o mr.title="Fix x" -o mr.description="Closes #3" origin HEAD
curl -H "Authorization: Bearer hbg_…" https://habegit.davebuilds.net/api/v1/repos
```

Private branches in a public repository are only visible when git sends your token, and git only answers auth challenges. The device sign-in configures this automatically; manually, use the header variant:

```bash
git config --global http.https://habegit.davebuilds.net/.extraHeader "X-Habegit-Token: hbg_…"
```

Public repositories: anonymous `git clone https://habegit.davebuilds.net/git/<owner>/<repo>.git`, web view at `https://habegit.davebuilds.net/<owner>/<repo>` without signing in (old `/p/…` links redirect).

## Git LFS

Off by default. A repository admin turns it on under Settings → General (or `PATCH /api/v1/repos/<owner>/<repo>` with `{"lfs": true}` and an admin-scope token). Then, in the repository:

```bash
git lfs install            # once per machine, after installing git-lfs
git lfs track "*.psd"      # writes .gitattributes: commit it
```

- Only tracked files go to LFS (R2, `lfs/<repo-id>/<sha256>`); R2 checks the SHA-256 on upload. Up to 500 MB per file.
- Sign-in is the same as for git. Files referenced only from private branches are not served to people who cannot see those branches.
- The web view, raw links and `contents?raw=1` serve the real file. Diffs and tar.gz downloads contain the pointer files, and the web editor and `commit_files` commit files directly, without LFS.
- The push mirror and the import do not transfer LFS files; GitHub rejects mirror pushes that refer to LFS files it does not have.
- No file locking. Stored files are only removed together with the repository.

## Development & deployment

```bash
npm install
npx wrangler d1 migrations apply habegit --local
npm run dev            # wrangler dev on :8787 — uses .dev.vars (DEV_USER_EMAIL signs you in locally)
npm run typecheck
npm run deploy         # cf deploy (cloudflare.config.ts)
cf d1 migrations apply <habegit-d1-id> --dir migrations   # schema changes
```

`.dev.vars` (not committed):

```
DEV_USER_EMAIL=dev@example.com
PUBLIC_URL=http://localhost:8787
ENCRYPTION_KEY=local-dev-key
```

Production secret: `ENCRYPTION_KEY` (encrypts mirror/import tokens and webhook secrets). Resources: D1 `habegit`, R2 `habegit-objects`, Queue `habegit-events`, Durable Object class `RepoStore`, custom domain `habegit.davebuilds.net`.

## Limits

- Push size: one push request may be up to the zone's request body limit (500 MB on this Enterprise zone). Tested: Django (570k objects, 294 MB pack) pushed in ~4.5 min and cloned back in ~2 min; express.js (34k objects) push 22 s / clone 10 s.
- Packs are served without deltas (objects are stored individually, compressed), so clones transfer more bytes than from GitHub.
- Per-request CPU limit is 5 minutes (configured); a single repository DO holds up to 10 GB.
- No SSH, no CI runner, no blame view.
