import type { RepoStore } from "./store";
import { isTreeMode, isSubmoduleMode, isSymlinkMode } from "./objects";
import { enc } from "./util";

function octal(n: number, len: number) {
  return n.toString(8).padStart(len - 1, "0") + "\0";
}

function header(name: string, size: number, mode: number, type: string, mtime: number, linkname = ""): Uint8Array {
  const h = new Uint8Array(512);
  const put = (s: string, off: number, len: number) => h.set(enc.encode(s).subarray(0, len), off);
  put(name, 0, 100);
  put(octal(mode, 8), 100, 8);
  put(octal(0, 8), 108, 8);
  put(octal(0, 8), 116, 8);
  put(octal(size, 12), 124, 12);
  put(octal(mtime, 12), 136, 12);
  put("        ", 148, 8);
  put(type, 156, 1);
  put(linkname, 157, 100);
  put("ustar\0", 257, 6);
  put("00", 263, 2);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  put(octal(sum, 7) + " ", 148, 8);
  return h;
}

function paxHeader(path: string, linkpath: string, mtime: number): Uint8Array[] {
  const rec = (k: string, v: string) => {
    const body = ` ${k}=${v}\n`;
    let len = enc.encode(body).length;
    len += String(len).length;
    if (String(len).length !== String(len - String(len).length).length) len++;
    return `${len}${body}`;
  };
  // names and link targets that do not fit into the 100 bytes of the plain header
  const long = (s: string) => enc.encode(s).length > 99;
  if (!long(path) && !long(linkpath)) return [];
  const data = enc.encode((long(path) ? rec("path", path) : "") + (long(linkpath) ? rec("linkpath", linkpath) : ""));
  return [header("././@PaxHeader", data.length, 0o644, "x", mtime), data, new Uint8Array((512 - (data.length % 512)) % 512)];
}

export async function archive(store: RepoStore, commit: string, prefix: string): Promise<ReadableStream<Uint8Array>> {
  const info = await store.commitInfo(commit);
  if (!info) throw new Error("unknown commit");
  const mtime = info.time;
  const stack: [string, string][] = [[info.tree, prefix ? prefix.replace(/\/?$/, "/") : ""]];
  const pending: [string, string, string][] = []; // path, mode, oid
  const raw = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (pending.length) {
          const [path, mode, oid] = pending.shift()!;
          const o = await store.getObject(oid);
          if (!o) continue;
          const link = isSymlinkMode(mode) ? new TextDecoder().decode(o.data) : "";
          const parts = paxHeader(path, link, mtime);
          if (isSymlinkMode(mode)) {
            parts.push(header(path.slice(0, 99), 0, 0o777, "2", mtime, link.slice(0, 99)));
          } else {
            parts.push(header(path.slice(0, 99), o.data.length, mode === "100755" ? 0o755 : 0o644, "0", mtime), o.data, new Uint8Array((512 - (o.data.length % 512)) % 512));
          }
          for (const p of parts) controller.enqueue(p);
          return;
        }
        if (!stack.length) {
          controller.enqueue(new Uint8Array(1024));
          controller.close();
          return;
        }
        const [t, p] = stack.pop()!;
        for (const e of await store.readTree(t)) {
          if (isTreeMode(e.mode)) stack.push([e.oid, p + e.name + "/"]);
          else if (!isSubmoduleMode(e.mode)) pending.push([p + e.name, e.mode, e.oid]);
        }
      }
    },
  });
  return raw.pipeThrough(new CompressionStream("gzip"));
}
