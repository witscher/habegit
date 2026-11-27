import { Hono } from "hono";
import type { Env, EventMessage } from "./env";
import type { AppEnv } from "./lib/ctx";
import { git } from "./routes/git";
import { api } from "./api";
import { mcp } from "./mcp";
import { ui } from "./ui";
import { processEvent } from "./lib/events";

export { RepoStore } from "./git/store";

const app = new Hono<AppEnv>();

app.get("/healthz", (c) => c.text("ok"));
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
