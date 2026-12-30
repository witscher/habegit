import type { RepoStore } from "./store";
import { GitError } from "./store";
import { pkt, FLUSH, DELIM, StreamReader, pktText, demuxSideband } from "./pktline";
import { readPack, writePackStream } from "./pack";
import { concat, ZERO_OID, matchesAny } from "./util";

const UA = "git/2.47.0 (habegit)";

function normalizeUrl(url: string) {
  let u = url.trim().replace(/\/+$/, "");
  if (!/\.git$/.test(u) && /github\.com\//.test(u)) u += ".git";
  return u;
}

function headers(auth: string | null, extra: Record<string, string> = {}) {
  const h: Record<string, string> = { "user-agent": UA, ...extra };
  if (auth) h.authorization = auth;
  return h;
}

async function discoverV2(url: string, auth: string | null) {
  const r = await fetch(`${url}/info/refs?service=git-upload-pack`, { headers: headers(auth, { "git-protocol": "version=2" }) });
  if (r.status === 401 || r.status === 403 || r.status === 404) throw new GitError(`remote returned ${r.status}: repository not found or access denied`);
  if (!r.ok) throw new GitError(`remote returned ${r.status}`);
  const text = await r.text();
  if (!text.includes("version 2")) throw new GitError("remote does not support git protocol v2");
}

export async function lsRemote(url: string, auth: string | null): Promise<{ refs: { name: string; oid: string }[]; head: string | null }> {
  url = normalizeUrl(url);
  await discoverV2(url, auth);
  const body = concat([pkt("command=ls-refs\n"), pkt("agent=habegit/1.0\n"), pkt("object-format=sha1\n"), DELIM, pkt("symrefs\n"), pkt("peel\n"), pkt("ref-prefix HEAD\n"), pkt("ref-prefix refs/heads/\n"), pkt("ref-prefix refs/tags/\n"), FLUSH]);
  const r = await fetch(`${url}/git-upload-pack`, {
    method: "POST",
    headers: headers(auth, { "git-protocol": "version=2", "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result" }),
    body,
  });
  if (!r.ok) throw new GitError(`ls-refs failed: ${r.status}`);
  const reader = new StreamReader(r.body!);
  const refs: { name: string; oid: string }[] = [];
  let head: string | null = null;
  for (;;) {
    const it = await reader.readPkt();
    if (!it || it.type === "flush") break;
    const t = pktText(it);
    if (!t) continue;
    const parts = t.split(" ");
    if (parts[1] === "HEAD") {
      const sym = parts.find((p) => p.startsWith("symref-target:"));
      if (sym) head = sym.slice(14);
      continue;
    }
    if (parts[0] === "unborn") continue;
    refs.push({ oid: parts[0], name: parts[1] });
  }
  return { refs, head };
}

export async function importFromRemote(store: RepoStore, rawUrl: string, auth: string | null) {
  const url = normalizeUrl(rawUrl);
  const { refs, head } = await lsRemote(url, auth);
  const wanted = refs.filter((r) => (r.name.startsWith("refs/heads/") || r.name.startsWith("refs/tags/")) && !r.name.endsWith("^{}"));
  const wants = [...new Set(wanted.map((r) => r.oid))].filter((o) => !store.has(o));
  let objects = 0;
  if (wants.length) {
    const haves = store.listRefs().map((r) => r.oid);
    const lines = [pkt("command=fetch\n"), pkt("agent=habegit/1.0\n"), pkt("object-format=sha1\n"), DELIM, pkt("ofs-delta\n"), pkt("no-progress\n")];
    for (const w of wants) lines.push(pkt(`want ${w}\n`));
    for (const h of haves) lines.push(pkt(`have ${h}\n`));
    lines.push(pkt("done\n"), FLUSH);
    const r = await fetch(`${url}/git-upload-pack`, {
      method: "POST",
      headers: headers(auth, { "git-protocol": "version=2", "content-type": "application/x-git-upload-pack-request", accept: "application/x-git-upload-pack-result" }),
      body: concat(lines),
    });
    if (!r.ok) throw new GitError(`fetch failed: ${r.status}`);
    const reader = new StreamReader(r.body!);
    // read sections until "packfile"
    for (;;) {
      const it = await reader.readPkt();
      if (!it) throw new GitError("unexpected end of fetch response");
      const t = pktText(it);
      if (t === "packfile") break;
      if (t && t.startsWith("ERR")) throw new GitError("remote: " + t);
    }
    const packStream = demuxSideband(reader);
    const res = await readPack(new StreamReader(packStream), store.packSink());
    objects = res.count;
  }
  // update refs to match the remote
  const current = new Map(store.listRefs().map((r) => [r.name, r.oid]));
  const updates = wanted.filter((r) => current.get(r.name) !== r.oid && store.has(r.oid)).map((r) => ({ ref: r.name, old: current.get(r.name) ?? ZERO_OID, new: r.oid }));
  if (updates.length) store.applyRefUpdates(updates, false);
  if (head && wanted.some((r) => r.name === head)) store.setHead(head);
  return { refs: wanted.length, objects, head, updated: updates.map((u) => u.ref) };
}

export async function pushMirror(store: RepoStore, rawUrl: string, auth: string | null, hidden: string[]) {
  const url = normalizeUrl(rawUrl);
  const r = await fetch(`${url}/info/refs?service=git-receive-pack`, { headers: headers(auth) });
  if (!r.ok) throw new GitError(`remote returned ${r.status} for receive-pack discovery`);
  const reader = new StreamReader(r.body!);
  const remote = new Map<string, string>();
  let caps = new Set<string>();
  let sawService = false;
  for (;;) {
    const it = await reader.readPkt();
    if (!it) break;
    if (it.type === "flush") {
      if (!sawService) {
        sawService = true;
        continue;
      }
      break;
    }
    let t = pktText(it);
    if (!t) continue;
    if (t.startsWith("# service=")) continue;
    sawService = true;
    const nul = t.indexOf("\0");
    if (nul >= 0) {
      caps = new Set(t.slice(nul + 1).split(" "));
      t = t.slice(0, nul);
    }
    const [oid, name] = t.split(" ");
    if (name && name !== "capabilities^{}") remote.set(name, oid);
  }
  const local = store.visibleRefs(hidden).filter((x) => x.name.startsWith("refs/heads/") || x.name.startsWith("refs/tags/"));
  const localMap = new Map(local.map((x) => [x.name, x.oid]));
  const cmds: { ref: string; old: string; new: string }[] = [];
  for (const l of local) if (remote.get(l.name) !== l.oid) cmds.push({ ref: l.name, old: remote.get(l.name) ?? ZERO_OID, new: l.oid });
  for (const [name, oid] of remote) {
    if ((name.startsWith("refs/heads/") || name.startsWith("refs/tags/")) && !localMap.has(name) && !matchesAny(name, hidden)) cmds.push({ ref: name, old: oid, new: ZERO_OID });
  }
  if (!cmds.length) return { updated: [], message: "up to date" };
  const haves = [...remote.values()].filter((o) => store.has(o));
  const wants = cmds.filter((c) => c.new !== ZERO_OID).map((c) => c.new);
  const lines: Uint8Array[] = [];
  const capStr = ["report-status", "agent=habegit/1.0"].concat(caps.has("delete-refs") ? ["delete-refs"] : []).join(" ");
  cmds.forEach((c, i) => lines.push(pkt(`${c.old} ${c.new} ${c.ref}${i === 0 ? "\0" + capStr : ""}\n`)));
  lines.push(FLUSH);
  let body: BodyInit;
  if (wants.length) {
    const en = await store.enumerateObjects({ wants, haves });
    const pack = writePackStream(store.packSource(en.objects));
    const prefix = concat(lines);
    const pr = pack.getReader();
    let sent = false;
    body = new ReadableStream<Uint8Array>({
      async pull(c) {
        if (!sent) {
          sent = true;
          c.enqueue(prefix);
          return;
        }
        const { value, done } = await pr.read();
        if (done) c.close();
        else c.enqueue(value);
      },
    });
  } else body = concat(lines);
  const pr = await fetch(`${url}/git-receive-pack`, {
    method: "POST",
    headers: headers(auth, { "content-type": "application/x-git-receive-pack-request", accept: "application/x-git-receive-pack-result" }),
    body,
    // @ts-expect-error duplex is required for streaming bodies in some runtimes
    duplex: "half",
  });
  if (!pr.ok) throw new GitError(`push failed: ${pr.status} ${await pr.text()}`);
  const rr = new StreamReader(pr.body!);
  const report: string[] = [];
  for (;;) {
    const it = await rr.readPkt();
    if (!it || it.type === "flush") break;
    const t = pktText(it);
    if (t) report.push(t);
  }
  const refused = report.filter((l) => !/^(unpack ok|ok )/.test(l));
  if (refused.length) throw new GitError(`the remote refused ${refused.length} of ${cmds.length} ref(s): ${refused.map((l) => l.replace(/^ng /, "")).join("; ")}`);
  return { updated: cmds.map((c) => c.ref), message: report.join("\n") };
}
