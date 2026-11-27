import { Hono } from "hono";
import type { AppEnv } from "../lib/ctx";
export const mcp = new Hono<AppEnv>();
mcp.all("*", (c) => c.text("todo", 501));
