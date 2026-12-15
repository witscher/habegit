import type { GitCtx, RefUpdate } from "../env";
import type { RepoStore } from "./store";
import { GitError } from "./store";
import { pkt, FLUSH, DELIM, sideband, StreamReader, pktText, type PktItem } from "./pktline";
import { readPack, writePackStream } from "./pack";
import { enc, concat, isOid, ZERO_OID, matchesAny, type ObjType } from "./util";
import { parseTag } from "./objects";

const AGENT = "agent=habegit/1.0";

function gitResponse(body: BodyInit, type: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": type,
      "cache-control": "no-cache, max-age=0, must-revalidate",
      expires: "Fri, 01 Jan 1980 00:00:00 GMT",
      pragma: "no-cache",
    },
  });
}

function requestBody(request: Request): ReadableStream<Uint8Array> {
  let body = request.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  const ce = request.headers.get("content-encoding");
  if (ce && /gzip/i.test(ce)) body = body.pipeThrough(new DecompressionStream("gzip"));
  return body;
}

export async function handleGitRequest(store: RepoStore, request: Request, ctx: GitCtx): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const protoV2 = /version=2/.test(request.headers.get("git-protocol") ?? "");
  if (path.endsWith("/info/refs")) {
    const service = url.searchParams.get("service");
    if (service === "git-upload-pack") return protoV2 ? advertiseV2(ctx) : advertiseV0Upload(store, ctx);
    if (service === "git-receive-pack") {
      if (!ctx.canWrite) return new Response("forbidden", { status: 403 });
      return advertiseReceive(store, ctx);
    }
    return new Response("dumb HTTP protocol is not supported", { status: 403 });
  }
  if (path.endsWith("/git-upload-pack") && request.method === "POST") {
    const reader = new StreamReader(requestBody(request));
    if (protoV2) return uploadPackV2(store, ctx, reader);
    return uploadPackV0(store, ctx, reader);
  }
  if (path.endsWith("/git-receive-pack") && request.method === "POST") {
    if (!ctx.canWrite) return new Response("forbidden", { status: 403 });
    return receivePack(store, ctx, new StreamReader(requestBody(request)));
  }
  return new Response("not found", { status: 404 });
}

// ------------------------------------------------------------------ advertisement
function advertiseV2(ctx: GitCtx): Response {
  const body = concat([
    pkt("# service=git-upload-pack\n"),
    FLUSH,
    pkt("version 2\n"),
    pkt(AGENT + "\n"),
    pkt("ls-refs=unborn\n"),
    // partial clones fetch blobs by oid later, which cannot be checked against hidden branches cheaply
    pkt(ctx.hidden.length ? "fetch=shallow\n" : "fetch=shallow filter\n"),
    pkt("server-option\n"),
    pkt("object-format=sha1\n"),
    FLUSH,
  ]);
  return gitResponse(body, "application/x-git-upload-pack-advertisement");
}

async function refLinesV0(store: RepoStore, ctx: GitCtx, caps: string, includeHead: boolean): Promise<Uint8Array[]> {
  const refs = store.visibleRefs(ctx.hidden);
  const lines: string[] = [];
  const head = store.headTarget();
  const headOid = refs.find((r) => r.name === head)?.oid;
  if (includeHead && headOid) lines.push(`${headOid} HEAD`);
  for (const r of refs) {
    lines.push(`${r.oid} ${r.name}`);
    if (r.name.startsWith("refs/tags/") && store.objectMeta(r.oid)?.type === "tag") {
      const p = await store.peel(r.oid);
      lines.push(`${p.oid} ${r.name}^{}`);
    }
  }
  if (!lines.length) lines.push(`${ZERO_OID} capabilities^{}`);
  return lines.map((l, i) => pkt(i === 0 ? `${l}\0${caps}\n` : `${l}\n`));
}

async function advertiseV0Upload(store: RepoStore, ctx: GitCtx): Promise<Response> {
  const head = store.headTarget();
  const caps = [
    "multi_ack_detailed",
    "no-done",
    "side-band-64k",
    "thin-pack",
    "ofs-delta",
    "shallow",
    "deepen-since",
    "deepen-not",
    "deepen-relative",
    "no-progress",
    "include-tag",
    "allow-tip-sha1-in-want",
    "allow-reachable-sha1-in-want",
    ...(ctx.hidden.length ? [] : ["filter"]),
    `symref=HEAD:${head}`,
    "object-format=sha1",
    AGENT,
  ].join(" ");
  const lines = await refLinesV0(store, ctx, caps, true);
  return gitResponse(concat([pkt("# service=git-upload-pack\n"), FLUSH, ...lines, FLUSH]), "application/x-git-upload-pack-advertisement");
}

async function advertiseReceive(store: RepoStore, ctx: GitCtx): Promise<Response> {
  const caps = ["report-status", "report-status-v2", "delete-refs", "side-band-64k", "quiet", "atomic", "ofs-delta", "push-options", "object-format=sha1", AGENT].join(" ");
  const lines = await refLinesV0(store, { ...ctx, hidden: [] }, caps, false);
  return gitResponse(concat([pkt("# service=git-receive-pack\n"), FLUSH, ...lines, FLUSH]), "application/x-git-receive-pack-advertisement");
}

// ------------------------------------------------------------------ visibility
/**
 * Returns a check for "may this caller name this object?": a visible ref tip (or its peeled target), or a
 * commit reachable from one. With no hidden refs everything in the store is visible. Every oid a client
 * sends (want, have, shallow, deepen-not) must pass it, or hidden branches leak through the protocol.
 */
async function visibilityCheck(store: RepoStore, ctx: GitCtx): Promise<(oid: string) => Promise<boolean>> {
  if (!ctx.hidden.length) return async (oid) => isOid(oid) && !!store.objectMeta(oid);
  const tips = new Set<string>();
  const commitTips: string[] = [];
  for (const r of store.visibleRefs(ctx.hidden)) {
    tips.add(r.oid);
    const p = await store.peel(r.oid);
    tips.add(p.oid);
    if (p.type === "commit") commitTips.push(p.oid);
  }
  const cache = new Map<string, boolean>();
  return async (oid) => {
    if (!isOid(oid) || !store.objectMeta(oid)) return false;
    if (tips.has(oid)) return true;
    const hit = cache.get(oid);
    if (hit !== undefined) return hit;
    let ok = false;
    if (store.objectMeta(oid)!.type === "commit") {
      for (const t of commitTips) {
        if (await store.isAncestor(oid, t)) {
          ok = true;
          break;
        }
      }
    }
    cache.set(oid, ok);
    return ok;
  };
}

async function validateWants(visible: (oid: string) => Promise<boolean>, wants: string[]): Promise<string | null> {
  for (const w of wants) if (!(await visible(w))) return `not our ref ${w}`;
  return null;
}

/** Drop haves and shallow lines the caller may not name (they would ACK or seed hidden history). */
async function restrictClientOids(store: RepoStore, visible: (oid: string) => Promise<boolean>, f: FetchArgs) {
  const haves: string[] = [];
  for (const h of f.haves) if (store.objectMeta(h)?.type === "commit" && (await visible(h))) haves.push(h);
  f.haves = haves;
  const shallow = new Set<string>();
  for (const s of f.shallow) if (await visible(s)) shallow.add(s);
  f.shallow = shallow;
}

// ------------------------------------------------------------------ v2
async function readUntil(reader: StreamReader, stopAt: "flush"): Promise<PktItem[]> {
  const items: PktItem[] = [];
  for (;;) {
    const it = await reader.readPkt();
    if (!it) break;
    items.push(it);
    if (it.type === stopAt) break;
  }
  // consume the remainder so the request stream is fully read before responding
  try {
    await reader.readRest();
  } catch {}
  return items;
}

async function uploadPackV2(store: RepoStore, ctx: GitCtx, reader: StreamReader): Promise<Response> {
  const items = await readUntil(reader, "flush");
  let command = "";
  const args: string[] = [];
  let inArgs = false;
  for (const it of items) {
    if (it.type === "delim") {
      inArgs = true;
      continue;
    }
    const t = pktText(it);
    if (t == null) continue;
    if (!inArgs) {
      if (t.startsWith("command=")) command = t.slice(8);
    } else args.push(t);
  }
  if (command === "ls-refs") return lsRefs(store, ctx, args);
  if (command === "fetch") return fetchV2(store, ctx, args);
  return gitResponse(concat([pkt("ERR unknown command " + command + "\n")]), "application/x-git-upload-pack-result");
}

async function lsRefs(store: RepoStore, ctx: GitCtx, args: string[]): Promise<Response> {
  const symrefs = args.includes("symrefs");
  const peel = args.includes("peel");
  const unborn = args.includes("unborn");
  const prefixes = args.filter((a) => a.startsWith("ref-prefix ")).map((a) => a.slice(11));
  const match = (name: string) => !prefixes.length || prefixes.some((p) => name.startsWith(p));
  const refs = store.visibleRefs(ctx.hidden);
  const out: Uint8Array[] = [];
  const head = store.headTarget();
  const headOid = refs.find((r) => r.name === head)?.oid;
  if (match("HEAD")) {
    if (headOid) out.push(pkt(`${headOid} HEAD${symrefs ? ` symref-target:${head}` : ""}\n`));
    else if (unborn && !matchesAny(head, ctx.hidden)) out.push(pkt(`unborn HEAD${symrefs ? ` symref-target:${head}` : ""}\n`));
  }
  for (const r of refs) {
    if (!match(r.name)) continue;
    let line = `${r.oid} ${r.name}`;
    if (peel && r.name.startsWith("refs/tags/") && store.objectMeta(r.oid)?.type === "tag") {
      const p = await store.peel(r.oid);
      line += ` peeled:${p.oid}`;
    }
    out.push(pkt(line + "\n"));
  }
  out.push(FLUSH);
  return gitResponse(concat(out), "application/x-git-upload-pack-result");
}

interface FetchArgs {
  wants: string[];
  haves: string[];
  done: boolean;
  noProgress: boolean;
  includeTag: boolean;
  depth?: number;
  deepenSince?: number;
  deepenNot: string[];
  deepenRelative: boolean;
  shallow: Set<string>;
  filterBlobs: boolean;
  wantRefs: string[];
}

function parseFetchArgs(args: string[]): FetchArgs {
  const f: FetchArgs = { wants: [], haves: [], done: false, noProgress: false, includeTag: false, deepenNot: [], deepenRelative: false, shallow: new Set(), filterBlobs: false, wantRefs: [] };
  for (const a of args) {
    const sp = a.indexOf(" ");
    const k = sp < 0 ? a : a.slice(0, sp);
    const v = sp < 0 ? "" : a.slice(sp + 1);
    switch (k) {
      case "want":
        f.wants.push(v.slice(0, 40));
        break;
      case "want-ref":
        f.wantRefs.push(v);
        break;
      case "have":
        f.haves.push(v.slice(0, 40));
        break;
      case "done":
        f.done = true;
        break;
      case "no-progress":
        f.noProgress = true;
        break;
      case "include-tag":
        f.includeTag = true;
        break;
      case "shallow":
        f.shallow.add(v);
        break;
      case "deepen":
        f.depth = parseInt(v, 10);
        break;
      case "deepen-since":
        f.deepenSince = parseInt(v, 10);
        break;
      case "deepen-not":
        f.deepenNot.push(v);
        break;
      case "deepen-relative":
        f.deepenRelative = true;
        break;
      case "filter":
        if (v === "blob:none") f.filterBlobs = true;
        break;
    }
  }
  return f;
}

async function resolveDeepenNot(store: RepoStore, ctx: GitCtx, visible: (oid: string) => Promise<boolean>, refs: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of refs) {
    const c = await store.resolveCommit(r, ctx.hidden);
    if (c && (await visible(c))) out.push(c);
  }
  return out;
}

async function computeDepth(store: RepoStore, f: FetchArgs): Promise<number | undefined> {
  if (!f.depth) return undefined;
  if (f.depth >= 0x7fffffff) return Infinity; // --unshallow: full history, shallow-aware
  if (!f.deepenRelative) return f.depth;
  // relative: depth from current shallow boundary; approximate by adding the longest distance
  let extra = 0;
  for (const s of f.shallow) {
    for (const w of f.wants) {
      let d = 0;
      let cur: string | undefined = w;
      while (cur && cur !== s && d < 100000) {
        const info = await store.commitInfo(cur);
        cur = info?.parents[0];
        d++;
      }
      if (cur === s && d > extra) extra = d;
    }
  }
  return f.depth + extra + 1;
}

function progressMsg(s: string): Uint8Array[] {
  return sideband(2, enc.encode(s));
}

async function fetchV2(store: RepoStore, ctx: GitCtx, args: string[]): Promise<Response> {
  const f = parseFetchArgs(args);
  // want-ref support
  const visibleRefList = store.visibleRefs(ctx.hidden);
  const wantedRefs: string[] = [];
  for (const wr of f.wantRefs) {
    const r = visibleRefList.find((x) => x.name === wr);
    if (!r) return gitResponse(concat([pkt(`ERR unknown ref ${wr}\n`)]), "application/x-git-upload-pack-result");
    f.wants.push(r.oid);
    wantedRefs.push(`${r.oid} ${r.name}`);
  }
  const visible = await visibilityCheck(store, ctx);
  const err = await validateWants(visible, f.wants);
  if (err) return gitResponse(concat([pkt(`ERR upload-pack: ${err}\n`)]), "application/x-git-upload-pack-result");
  await restrictClientOids(store, visible, f);
  if (ctx.hidden.length) f.filterBlobs = false;

  const common: string[] = [...f.haves];
  const head: Uint8Array[] = [];
  if (!f.done) {
    head.push(pkt("acknowledgments\n"));
    if (!common.length) head.push(pkt("NAK\n"));
    for (const c of common) head.push(pkt(`ACK ${c}\n`));
    if (!common.length) {
      head.push(FLUSH);
      return gitResponse(concat(head), "application/x-git-upload-pack-result");
    }
    head.push(pkt("ready\n"));
    head.push(DELIM);
  }
  const deepening = !!(f.depth || f.deepenSince || f.deepenNot.length);
  const depth = f.deepenRelative ? f.depth : await computeDepth(store, f);
  const enumRes = await store.enumerateObjects({
    deepenRelative: f.deepenRelative,
    wants: f.wants,
    haves: common,
    depth,
    deepenSince: f.deepenSince,
    deepenNot: await resolveDeepenNot(store, ctx, visible, f.deepenNot),
    clientShallow: f.shallow,
    includeTag: f.includeTag,
    filterBlobs: f.filterBlobs,
    hidden: ctx.hidden,
  });
  if (deepening || f.shallow.size) {
    head.push(pkt("shallow-info\n"));
    for (const s of enumRes.shallow) head.push(pkt(`shallow ${s}\n`));
    for (const s of enumRes.unshallow) head.push(pkt(`unshallow ${s}\n`));
    head.push(DELIM);
  }
  if (wantedRefs.length) {
    head.push(pkt("wanted-refs\n"));
    for (const w of wantedRefs) head.push(pkt(w + "\n"));
    head.push(DELIM);
  }
  head.push(pkt("packfile\n"));
  if (!f.noProgress) head.push(...progressMsg(`habegit: enumerating objects: ${enumRes.objects.length}, done.\n`));
  return gitResponse(packResponseStream(store, enumRes.objects, head, true), "application/x-git-upload-pack-result");
}

function packResponseStream(store: RepoStore, objects: { oid: string; type: ObjType }[], prefix: Uint8Array[], useSideband: boolean): ReadableStream<Uint8Array> {
  const pack = writePackStream(store.packSource(objects));
  const reader = pack.getReader();
  let sentPrefix = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sentPrefix) {
        sentPrefix = true;
        if (prefix.length) controller.enqueue(concat(prefix));
        return;
      }
      try {
        const { value, done } = await reader.read();
        if (done) {
          if (useSideband) controller.enqueue(FLUSH);
          controller.close();
          return;
        }
        if (useSideband) for (const p of sideband(1, value)) controller.enqueue(p);
        else controller.enqueue(value);
      } catch (e) {
        console.error("pack stream error", e);
        if (useSideband) controller.enqueue(concat(sideband(3, enc.encode("habegit: " + (e as Error).message + "\n"))));
        controller.close();
      }
    },
  });
}

// ------------------------------------------------------------------ v0 upload-pack
async function uploadPackV0(store: RepoStore, ctx: GitCtx, reader: StreamReader): Promise<Response> {
  const lines: (string | null)[] = []; // null = flush
  for (;;) {
    const it = await reader.readPkt();
    if (!it) break;
    if (it.type === "flush") {
      lines.push(null);
      continue;
    }
    const t = pktText(it);
    if (t != null) lines.push(t);
  }
  const firstFlush = lines.indexOf(null);
  const hasNegotiation = firstFlush >= 0 && firstFlush < lines.length - 1;
  let caps = new Set<string>();
  const f: FetchArgs = { wants: [], haves: [], done: false, noProgress: false, includeTag: false, deepenNot: [], deepenRelative: false, shallow: new Set(), filterBlobs: false, wantRefs: [] };
  for (const l of lines) {
    if (l == null) continue;
    if (l.startsWith("want ")) {
      const rest = l.slice(5);
      f.wants.push(rest.slice(0, 40));
      if (rest.length > 41) caps = new Set(rest.slice(41).split(" "));
    } else if (l.startsWith("have ")) f.haves.push(l.slice(5, 45));
    else if (l.startsWith("shallow ")) f.shallow.add(l.slice(8));
    else if (l.startsWith("deepen ")) f.depth = parseInt(l.slice(7), 10);
    else if (l.startsWith("deepen-since ")) f.deepenSince = parseInt(l.slice(13), 10);
    else if (l.startsWith("deepen-not ")) f.deepenNot.push(l.slice(11));
    else if (l.startsWith("filter ")) f.filterBlobs = l.slice(7) === "blob:none";
    else if (l === "done") f.done = true;
  }
  f.deepenRelative = caps.has("deepen-relative");
  f.noProgress = caps.has("no-progress");
  f.includeTag = caps.has("include-tag");
  const sb = caps.has("side-band-64k") || caps.has("side-band");
  const multiAck = caps.has("multi_ack_detailed");
  const noDone = caps.has("no-done");

  const visible = await visibilityCheck(store, ctx);
  const err = await validateWants(visible, f.wants);
  if (err) return gitResponse(concat([pkt(`ERR upload-pack: ${err}\n`)]), "application/x-git-upload-pack-result");
  await restrictClientOids(store, visible, f);
  if (ctx.hidden.length) f.filterBlobs = false;

  const out: Uint8Array[] = [];
  const deepening = !!(f.depth || f.deepenSince || f.deepenNot.length);
  const depth = f.deepenRelative ? f.depth : await computeDepth(store, f);
  const enumOpts = async (haves: string[]) =>
    store.enumerateObjects({
      deepenRelative: f.deepenRelative,
      wants: f.wants,
      haves,
      depth,
      deepenSince: f.deepenSince,
      deepenNot: await resolveDeepenNot(store, ctx, visible, f.deepenNot),
      clientShallow: f.shallow,
      includeTag: f.includeTag,
      filterBlobs: f.filterBlobs,
      hidden: ctx.hidden,
    });

  const common = [...f.haves];
  let res: Awaited<ReturnType<typeof enumOpts>> | null = null;
  if (deepening) {
    res = await enumOpts(common);
    for (const s of res.shallow) out.push(pkt(`shallow ${s}\n`));
    for (const s of res.unshallow) out.push(pkt(`unshallow ${s}\n`));
    out.push(FLUSH);
    // stateless handshake: a request with only the want section gets only the shallow list
    if (!hasNegotiation) return gitResponse(concat(out), "application/x-git-upload-pack-result");
  }
  const last = common[common.length - 1];
  let sendPack = false;
  if (f.done) {
    if (multiAck) for (const c of common) out.push(pkt(`ACK ${c} common\n`));
    out.push(pkt(last ? `ACK ${last}\n` : "NAK\n"));
    sendPack = true;
  } else {
    if (multiAck) {
      for (const c of common) out.push(pkt(`ACK ${c} common\n`));
      if (last) out.push(pkt(`ACK ${last} ready\n`));
      out.push(pkt("NAK\n"));
      if (noDone && last) {
        out.push(pkt(`ACK ${last}\n`));
        sendPack = true;
      }
    } else {
      out.push(pkt(last ? `ACK ${last}\n` : "NAK\n"));
    }
  }
  if (!sendPack) return gitResponse(concat(out), "application/x-git-upload-pack-result");
  if (!res) res = await enumOpts(common);
  if (sb && !f.noProgress) out.push(...progressMsg(`habegit: enumerating objects: ${res.objects.length}, done.\n`));
  return gitResponse(packResponseStream(store, res.objects, out, sb), "application/x-git-upload-pack-result");
}

// ------------------------------------------------------------------ receive-pack
async function receivePack(store: RepoStore, ctx: GitCtx, reader: StreamReader): Promise<Response> {
  const cmds: RefUpdate[] = [];
  let caps = new Set<string>();
  for (;;) {
    const it = await reader.readPkt();
    if (!it || it.type === "flush") break;
    if (it.type !== "data") continue;
    let line = new TextDecoder().decode(it.data);
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      caps = new Set(line.slice(nul + 1).trim().split(" "));
      line = line.slice(0, nul);
    }
    line = line.replace(/\n$/, "");
    // a shallow client announces its boundary; that is not a ref command. If the pushed history really
    // needs commits the server lacks, the connectivity check below rejects it.
    if (line.startsWith("shallow ")) continue;
    const [o, n, ref] = line.split(" ");
    if (!ref || !isOid(o) || !isOid(n)) continue;
    cmds.push({ old: o, new: n, ref });
  }
  const pushOptions: string[] = [];
  if (caps.has("push-options")) {
    for (;;) {
      const it = await reader.readPkt();
      if (!it || it.type === "flush") break;
      const t = pktText(it);
      if (t != null) pushOptions.push(t);
    }
  }
  const sb = caps.has("side-band-64k") || caps.has("side-band");
  const quiet = caps.has("quiet");
  const atomic = caps.has("atomic");
  const needsPack = cmds.some((c) => c.new !== ZERO_OID);

  // Note: the request body must be fully consumed before a response is returned,
  // so progress messages are buffered and sent ahead of the report.
  const out: Uint8Array[] = [];
  const progress = (msg: string) => {
    if (sb && !quiet) out.push(...sideband(2, enc.encode(msg)));
  };
  let unpackError: string | null = null;
  let unpacked = 0;
  if (needsPack) {
    try {
      const r = await readPack(reader, store.packSink());
      unpacked = r.count;
      progress(`habegit: received ${r.count} objects\n`);
    } catch (e) {
      unpackError = (e as Error).message || "unpack failed";
      console.error("unpack error", e);
    }
  } else {
    try {
      await reader.readRest();
    } catch {}
  }
  const status = new Map<string, string | null>();
  if (!unpackError) {
    for (const c of cmds) status.set(c.ref, await checkCommand(store, ctx, c));
    const newOids = cmds.filter((c) => c.new !== ZERO_OID && !status.get(c.ref)).map((c) => c.new);
    if (newOids.length) {
      try {
        const haves = store.listRefs().map((r) => r.oid);
        await store.enumerateObjects({ wants: newOids, haves, verifyOnly: true });
      } catch (e) {
        for (const c of cmds) if (c.new !== ZERO_OID && !status.get(c.ref)) status.set(c.ref, "missing necessary objects");
        console.error("connectivity", e);
      }
    }
    if (atomic && [...status.values()].some((s) => s)) {
      for (const c of cmds) if (!status.get(c.ref)) status.set(c.ref, "atomic push failure");
    } else {
      const toApply = cmds.filter((c) => !status.get(c.ref));
      if (toApply.length) {
        const r = store.applyRefUpdates(toApply, atomic);
        for (const [k, v] of r) status.set(k, v);
      }
    }
  } else {
    for (const c of cmds) status.set(c.ref, "unpacker error");
  }
  const report: Uint8Array[] = [pkt(unpackError ? `unpack ${unpackError}\n` : "unpack ok\n")];
  for (const c of cmds) {
    const s = status.get(c.ref);
    report.push(pkt(s ? `ng ${c.ref} ${s}\n` : `ok ${c.ref}\n`));
  }
  report.push(FLUSH);
  const reportBytes = concat(report);
  const applied = cmds.filter((c) => !status.get(c.ref));
  if (applied.length) {
    const mrHint = await store.onPushed(ctx, applied, pushOptions);
    if (mrHint && sb) out.push(...sideband(2, enc.encode(mrHint)));
  }
  if (sb) {
    out.push(...sideband(1, reportBytes));
    out.push(FLUSH);
  } else out.push(reportBytes);
  void unpacked;
  return gitResponse(concat(out), "application/x-git-receive-pack-result");
}

async function checkCommand(store: RepoStore, ctx: GitCtx, c: RefUpdate): Promise<string | null> {
  if (!/^refs\/(heads|tags)\/[^\s]+$/.test(c.ref) || c.ref.includes("..") || c.ref.endsWith(".lock") || c.ref.endsWith("/")) {
    return "funny refname (only refs/heads/* and refs/tags/* can be pushed)";
  }
  const isDelete = c.new === ZERO_OID;
  if (!isDelete && !store.objectMeta(c.new)) return "missing object";
  if (!isDelete && c.ref.startsWith("refs/heads/")) {
    const p = await store.peel(c.new);
    if (p.type !== "commit") return "branch must point to a commit";
  }
  const rule = ctx.protected.find((r) => matchesAny(c.ref, [r.pattern]));
  if (rule && c.ref.startsWith("refs/heads/")) {
    if (rule.requireMergeRequest && !ctx.isAdmin) return "protected branch: changes must go through a merge request";
    if (isDelete && !rule.allowDelete) return "protected branch: deletion not allowed";
    if (!isDelete && c.old !== ZERO_OID && !rule.allowForcePush) {
      if (!(await store.isAncestor(c.old, c.new))) return "protected branch: force push not allowed";
    }
  }
  if (c.ref === "refs/heads/" + store.headTarget().slice(11) && isDelete && !ctx.isAdmin) {
    return "refusing to delete the default branch";
  }
  return null;
}

export { parseTag };
