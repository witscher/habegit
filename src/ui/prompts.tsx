/** @jsxImportSource hono/jsx */
import { Icon } from "./components";
import type { RV } from "./common";
import type { Issue } from "../lib/db";

export interface Prompt {
  label: string;
  text: string;
}

function ctx(v: RV) {
  const base = v.c.env.PUBLIC_URL.replace(/\/+$/, "");
  const repo = `${v.rc.repo.owner}/${v.rc.repo.name}`;
  return {
    repo,
    clone: `${base}/git/${repo}.git`,
    setup: `If you are not connected to habeGit yet, follow ${base}/AGENTS.md first and skip what is already set up.`,
  };
}

/** Ready-made prompts for an existing repository. Write prompts only for people who can write. */
export function repoPrompts(v: RV): Prompt[] {
  const { repo, clone, setup } = ctx(v);
  const isPublic = v.rc.repo.visibility === "public";
  const out: Prompt[] = [
    {
      label: "Clone",
      text: `Clone the habeGit repository ${repo} into a new folder here: git clone ${clone}
${isPublic && !v.canWrite ? "It is public, so no sign-in is needed to clone it." : setup}
Then read the README and tell me in a few sentences what the project does and how to run it.`,
    },
  ];
  if (!v.canWrite) return out;
  out.push(
    {
      label: "Next issue",
      text: `Work on the habeGit repository ${repo} (clone ${clone} first if it is not here yet).
Take the most important open issue from the To do column, set it to In progress, implement it on a new branch and run the tests.
Then push, open a merge request that closes the issue, and set the issue to In review.
${setup}`,
    },
    {
      label: "Review MRs",
      text: `Review the open merge requests in the habeGit repository ${repo}.
For each one, read the description and the diff, leave inline comments on real problems, and tell me which ones are ready to merge. Do not merge anything yourself.
${setup}`,
    },
    {
      label: "Plan",
      text: `Look at the open issues and milestones of the habeGit repository ${repo}.
Propose a plan: milestones with start and due dates, which issues belong to which milestone, labels and priorities.
Show me the plan first and only change anything in habeGit after I agree.
${setup}`,
    },
  );
  return out;
}

/** Prompt for an empty repository: push the project the agent is working in. */
export function emptyRepoPrompt(v: RV): Prompt {
  const { repo, clone, setup } = ctx(v);
  return {
    label: "Push this project",
    text: `Push the project in this folder to my empty habeGit repository ${repo}: ${clone}
Make sure it is a git repository with at least one commit, and that .gitignore keeps secrets and build output out.
Add the URL as a remote (origin, or habegit if origin already exists) and push all branches and tags.
${setup}`,
  };
}

/** Prompt to hand one issue to an agent. */
export function issuePrompt(v: RV, issue: Issue): Prompt {
  const { repo, clone, setup } = ctx(v);
  return {
    label: `Issue #${issue.number}`,
    text: `Work on issue #${issue.number} "${issue.title}" in the habeGit repository ${repo} (clone ${clone} first if it is not here yet).
Read the issue and its comments, set it to In progress, implement it on a branch named issue-${issue.number}-<short-name> and run the tests.
Then push, open a merge request with "Closes #${issue.number}" in the description, and set the issue to In review.
${setup}`,
  };
}

/** Copyable prompt(s); with more than one, small tabs switch between them. */
export function PromptCard({ prompts, title, compact }: { prompts: Prompt[]; title?: string; compact?: boolean }) {
  if (!prompts.length) return null;
  return (
    <div class={`agent-snippet prompt-card ${compact ? "compact" : ""}`} data-prompts>
      <div class="as-head">
        <Icon name="terminal" />
        <span class="grow">{title ?? "Prompt for your coding agent"}</span>
        <button class="btn sm primary" type="button" data-copy={prompts[0].text} data-copied="Copied" data-prompt-copy>
          <Icon name="copy" /> Copy
        </button>
      </div>
      {prompts.length > 1 ? (
        <div class="as-tabs" role="tablist">
          {prompts.map((p, i) => (
            <button type="button" role="tab" class={i === 0 ? "on" : ""} aria-selected={i === 0 ? "true" : "false"} data-prompt={String(i)}>
              {p.label}
            </button>
          ))}
        </div>
      ) : null}
      {prompts.map((p, i) => (
        <pre class="as-body" data-prompt-body={String(i)} hidden={i > 0}>
          {p.text}
        </pre>
      ))}
    </div>
  );
}
