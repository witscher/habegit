import { Hono } from "hono";
import type { Env, EventMessage } from "./env";
import type { AppEnv } from "./lib/ctx";
import { git } from "./routes/git";
import { api } from "./api";
import { mcp } from "./mcp";
import { ui } from "./ui";
import { processEvent } from "./lib/events";
import { agentsMd } from "./agents-md";

export { RepoStore } from "./git/store";

const app = new Hono<AppEnv>();

app.get("/healthz", (c) => c.text("ok"));
// public setup guide for coding agents
for (const path of ["/AGENTS.md", "/agents.md", "/llms.txt"]) {
  app.get(path, (c) => c.body(agentsMd(c.env), 200, { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" }));
}
// agents that ask for Markdown on the start page get the setup guide instead of HTML
app.get("/", async (c, next) => {
  const accept = c.req.header("accept") ?? "";
  if (/text\/(markdown|plain)/.test(accept) && !accept.includes("text/html")) {
    return c.body(agentsMd(c.env), 200, { "content-type": "text/markdown; charset=utf-8", vary: "accept" });
  }
  await next();
});
// habeGit authenticates API/MCP clients with personal access tokens, not OAuth
const NO_OAUTH = { error: "unsupported_grant_type", error_description: "habegit does not support OAuth. Authenticate with a habeGit personal access token (Authorization: Bearer hbg_… or X-Habegit-Token: hbg_…), e.g. set HABEGIT_TOKEN for the Claude Code plugin." };
app.all("/.well-known/*", (c) => c.json(NO_OAUTH, 404));
app.all("/register", (c) => c.json(NO_OAUTH, 400));
app.all("/token", (c) => c.json(NO_OAUTH, 400));
app.get("/authorize", (c) => c.json(NO_OAUTH, 400));
app.route("/git", git as unknown as Hono<AppEnv>);
app.route("/api/v1", api);
app.route("/mcp", mcp);
app.route("/", ui);

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<EventMessage>, env: Env) {
    for (const m of batch.messages) {
      try {
        await processEvent(env, m.body);
        m.ack();
      } catch (e) {
        console.error("event processing failed", m.body.kind, e);
        m.retry({ delaySeconds: 30 });
      }
    }
  },
} satisfies ExportedHandler<Env, EventMessage>;
