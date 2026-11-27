# githab plugin for Claude Code

Use [githab](https://githab.davebuilds.net) repositories from Claude Code — locally and in **Claude Code cloud sessions** (claude.ai/code).

What it does:

- **SessionStart hook** — in cloud sessions (or when `GITHAB_CONFIGURE_GIT=1`): configures a git credential helper for the githab host, sets git user name/email, and clones the repositories listed in `GITHAB_REPOS` into `~/githab/<owner>/<name>`. Always: puts the `githab` CLI on `PATH` and tells Claude how githab works (auth status, cloned repos, MR/issue conventions).
- **MCP server** `githab` (remote, streamable HTTP at `$GITHAB_URL/mcp`) with 31 tools: repositories, branches, files, code search, commits, compare, commit files, issues, labels, milestones, roadmap, merge requests (create, review comments, merge).
- **`githab` CLI** — issues, MRs, roadmap, raw API from Bash.
- **Skills** — `githab` (background knowledge), `/githab:work-on-issue <n>`, `/githab:open-mr`, `/githab:triage`, `/githab:setup`.

## Install

**Cloud sessions (claude.ai/code):**

1. claude.ai → [Customize → Plugins](https://claude.ai/customize/plugins) → *Add marketplace* → `witscher/githab-claude-plugin` (private repo: give the Claude GitHub App access to it). Enable **githab**.
2. Edit your cloud environment:
   - **Network access**: *Limited* (keep package managers) and add `githab.davebuilds.net` to allowed domains — or *Full*.
   - **Environment variables**:
     ```
     GITHAB_TOKEN=ghb_…            # create at https://githab.davebuilds.net/settings/claude
     GITHAB_REPOS=david/my-repo    # optional, comma-separated owner/name[@branch]
     ```
     Alternatively keep the token out of the VM with a **network secret** for `githab.davebuilds.net`: header `Authorization`, prefix `Bearer`, value = token (then omit `GITHAB_TOKEN`).
3. Start a session. Ask e.g. "work on githab issue #12 in david/my-repo".

**Local Claude Code:**

```
/plugin marketplace add witscher/githab-claude-plugin
/plugin install githab@githab
```

and export `GITHAB_TOKEN` (or write it to `~/.config/githab/token`). Locally the hook does not touch your git config unless `GITHAB_CONFIGURE_GIT=1`; use `githab clone owner/name` to clone with credentials.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `GITHAB_URL` | `https://githab.davebuilds.net` | githab server |
| `GITHAB_TOKEN` | — | personal access token (`ghb_…`); `GITHAB_PAT` or `~/.config/githab/token` also work |
| `GITHAB_REPOS` | — | repositories to clone at session start |
| `GITHAB_CLONE_DIR` | `~/githab` | clone destination |
| `GITHAB_CONFIGURE_GIT` | `0` locally, implied in cloud | configure git credentials + clone |
| `GITHAB_GIT_NAME`, `GITHAB_GIT_EMAIL` | from your githab profile | commit identity if git has none |

How the token reaches each component: git uses a credential helper that reads `GITHAB_TOKEN`; the MCP server gets it as an `X-Githab-Token` header expanded from `GITHAB_TOKEN`. Because Claude Code hides `*_TOKEN` variables from plugin header helpers, the SessionStart hook also stores the token in `~/.config/githab/token` (mode 600) in cloud sessions, and the helper reads it from there. `Authorization` is left untouched so a network secret can be used instead.
