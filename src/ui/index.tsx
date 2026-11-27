import { Hono } from "hono";
import type { AppEnv } from "../lib/ctx";
export const ui = new Hono<AppEnv>();
ui.get("/", (c) => c.text("githab"));
