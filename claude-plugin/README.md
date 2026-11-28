# habeGit plugin for Claude Code

Use [habeGit](https://habegit.davebuilds.net) repositories from Claude Code — locally and in **Claude Code cloud sessions** (claude.ai/code).

The easiest way to set everything up is to tell Claude Code:

> Set up habeGit from https://habegit.davebuilds.net/AGENTS.md

Claude signs you in through the browser (you approve a code behind Cloudflare Access), configures git, installs this plugin and can then create repositories for you.

## What the plugin adds

- **MCP server** `habegit` (remote, streamable HTTP at `$HABEGIT_URL/mcp`) with 31 tools: repositories (incl. create), branches, files, code search, commits, compare, commit files, issues, labels, milestones, roadmap, merge requests (create, review comments, merge). Tool names: `mcp__plugin_habegit_habegit__*`.
- **`habegit` CLI** on `PATH`: `habegit login` (browser sign-in), `status`, `logout`, `repo create`, issues, MRs, roadmap, raw API.
- **SessionStart hook** — tells Claude how habeGit works (auth status, cloned repos, conventions). In cloud sessions (or with `HABEGIT_CONFIGURE_GIT=1`) it also configures git for the habeGit host from `HABEGIT_TOKEN` and clones the repositories in `HABEGIT_REPOS` into `~/habegit/<owner>/<name>`.
- **Skills** — `habegit` (background knowledge), `/habegit:setup`, `/habegit:work-on-issue <n>`, `/habegit:open-mr`, `/habegit:triage`.

## Install manually

**Local Claude Code**

```bash
claude plugin marketplace add witscher/habegit-claude
claude plugin install habegit@habegit
```

Then run `/reload-plugins` and sign in: `habegit login` (or ask Claude to "sign in to habeGit").

**Cloud sessions (claude.ai/code)**

1. claude.ai → [Customize → Plugins](https://claude.ai/customize/plugins) → *Add marketplace* → `witscher/habegit-claude`, enable **habegit** — or add this to a GitHub project's `.claude/settings.json`:
   ```json
   {
     "extraKnownMarketplaces": { "habegit": { "source": { "source": "github", "repo": "witscher/habegit-claude" } } },
     "enabledPlugins": { "habegit@habegit": true }
   }
   ```
2. Edit the cloud environment:
   - **Network access**: add `habegit.davebuilds.net` to the allowed domains.
   - **Environment variables** (for a permanent sign-in):
     ```
     HABEGIT_TOKEN=hbg_…            # create at https://habegit.davebuilds.net/settings/claude
     HABEGIT_REPOS=david/my-repo    # optional, comma-separated owner/name[@branch]
     ```
     Without `HABEGIT_TOKEN`, Claude can still sign in per session: it shows you a link and code that you approve on any device.
     Alternatively keep the token out of the VM with a **network secret** for `habegit.davebuilds.net`: header `Authorization`, prefix `Bearer`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HABEGIT_URL` | `https://habegit.davebuilds.net` | habeGit server |
| `HABEGIT_TOKEN` | — | personal access token (`hbg_…`); otherwise `~/.config/habegit/token` (written by `habegit login`) |
| `HABEGIT_REPOS` | — | repositories to clone at session start |
| `HABEGIT_CLONE_DIR` | `~/habegit` | clone destination |
| `HABEGIT_CONFIGURE_GIT` | `0` locally, implied in cloud | configure git from `HABEGIT_TOKEN` + clone |
| `HABEGIT_GIT_NAME`, `HABEGIT_GIT_EMAIL` | from your habeGit profile | commit identity if git has none |

How the token reaches each component: `~/.config/habegit/token` (mode 600) is the single source. Git reads it through `~/.config/habegit/gitconfig`, an include file that sends `X-Habegit-Token` with every request to the habeGit host (so private branches of public repositories are visible). The MCP server gets the same header from a headers helper. `Authorization` is left untouched so a network secret can be used instead.
