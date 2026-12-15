import { Marked, type Tokens } from "marked";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function safeUrl(href: string, base?: { raw: string; blob: string }): string | null {
  // browsers drop tabs and newlines anywhere in a URL and leading control characters/spaces, so
  // "java\tscript:" is still javascript: — normalise the same way before deciding
  const h = href.replace(/[\t\n\r]/g, "").replace(/^[\x00-\x20]+/, "").trim();
  if (/[\x00-\x1f\x7f]/.test(h)) return null;
  if (/^(https?:|mailto:)/i.test(h)) return h;
  if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return null; // javascript:, data:, etc.
  if (h.startsWith("#") || h.startsWith("/")) return h;
  if (base) return base.blob + "/" + h.replace(/^\.\//, "");
  return h;
}

export interface MdOpts {
  repoBase?: string; // /owner/repo  (for #123 and !12 refs)
  fileBase?: { raw: string; blob: string }; // for relative links in README
}

export function renderMarkdown(src: string, opts: MdOpts = {}): string {
  const md = new Marked({ gfm: true, breaks: false });
  md.use({
    renderer: {
      html(t: Tokens.HTML | Tokens.Tag) {
        // raw HTML is shown as text
        return esc(t.text);
      },
      link(t: Tokens.Link) {
        const u = safeUrl(t.href, opts.fileBase);
        const text = this.parser.parseInline(t.tokens);
        if (!u) return text;
        const ext = /^https?:/i.test(u) ? ' rel="nofollow noopener" target="_blank"' : "";
        return `<a href="${esc(u)}"${t.title ? ` title="${esc(t.title)}"` : ""}${ext}>${text}</a>`;
      },
      image(t: Tokens.Image) {
        let u = safeUrl(t.href, opts.fileBase ? { raw: opts.fileBase.raw, blob: opts.fileBase.raw } : undefined);
        if (!u) return esc(t.text);
        return `<img src="${esc(u)}" alt="${esc(t.text)}" loading="lazy">`;
      },
      code(t: Tokens.Code) {
        const lang = (t.lang || "").split(/\s/)[0];
        if (lang === "mermaid") return `<pre class="mermaid">${esc(t.text)}</pre>`;
        return `<pre><code${lang ? ` class="language-${esc(lang)}"` : ""}>${esc(t.text)}</code></pre>`;
      },
      checkbox({ checked }: Tokens.Checkbox) {
        return `<input type="checkbox" disabled${checked ? " checked" : ""}> `;
      },
    },
  });
  let html = md.parse(src ?? "", { async: false }) as string;
  if (opts.repoBase) {
    const base = opts.repoBase;
    // link #123, !12 and @user outside of code/pre/a tags
    html = html.replace(/(<(code|pre|a)\b[\s\S]*?<\/\2>)|(^|[\s(>])([#!])(\d+)\b|(^|[\s(>])@([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\b/g, (m, skip, _t, pre1, sigil, num, pre2, user) => {
      if (skip) return skip;
      if (sigil) return `${pre1}<a class="ref" href="${base}/${sigil === "#" ? "issues" : "merge_requests"}/${num}">${sigil}${num}</a>`;
      if (user) return `${pre2}<a class="mention" href="/${user}">@${user}</a>`;
      return m;
    });
  }
  return html;
}

export { esc };
