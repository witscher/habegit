(() => {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const api = (url, opts = {}) =>
    fetch(url, { credentials: "same-origin", ...opts, headers: { "content-type": "application/json", "x-habegit-csrf": "1", ...(opts.headers || {}) } }).then(async (r) => {
      const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || r.statusText);
      return j;
    });
  // "Sign in" returns to the page it was clicked on
  document.querySelectorAll("a[data-signin]").forEach((a) => {
    if (location.pathname !== "/login") a.href = "/login?next=" + encodeURIComponent(location.pathname + location.search);
  });
  const apiBase = (base) => "/api/v1/repos" + base.replace(/^\/p\//, "/");
  const timeAgo = (t) => {
    const s = Math.floor(Date.now() / 1000) - t;
    if (s < 60) return "just now";
    if (s < 3600) return Math.round(s / 60) + " min ago";
    if (s < 86400) return Math.round(s / 3600) + " hours ago";
    if (s < 2592000) return Math.round(s / 86400) + " days ago";
    if (s < 31536000) return Math.round(s / 2592000) + " months ago";
    return Math.round(s / 31536000) + " years ago";
  };

  // ---------------------------------------------------------------- syntax highlighting
  function splitHighlighted(html) {
    const lines = [];
    let cur = "";
    const stack = [];
    const re = /(<span[^>]*>)|(<\/span>)|(\n)|([^<\n]+|<)/g;
    let m;
    while ((m = re.exec(html))) {
      if (m[1]) {
        stack.push(m[1]);
        cur += m[1];
      } else if (m[2]) {
        stack.pop();
        cur += m[2];
      } else if (m[3]) {
        cur += "</span>".repeat(stack.length);
        lines.push(cur);
        cur = stack.join("");
      } else cur += m[4];
    }
    lines.push(cur);
    return lines;
  }
  function highlightBlobs() {
    if (!window.hljs) return;
    $$("table[data-lang]").forEach((t) => {
      if (t.dataset.hl !== "1") return;
      const cells = $$("td.lc", t);
      const text = cells.map((c) => c.textContent).join("\n");
      const lang = t.dataset.lang;
      let res;
      try {
        res = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang, ignoreIllegals: true }) : text.length < 100000 ? hljs.highlightAuto(text) : null;
      } catch (e) {
        res = null;
      }
      if (!res) return;
      const out = splitHighlighted(res.value);
      cells.forEach((c, i) => {
        c.innerHTML = out[i] ?? "";
        c.classList.add("hljs");
      });
    });
    $$(".markdown-body pre code[class*=language-]").forEach((el) => {
      try {
        hljs.highlightElement(el);
      } catch {}
    });
  }

  // ---------------------------------------------------------------- line anchors
  function markLines() {
    $$("tr.hl").forEach((r) => r.classList.remove("hl"));
    const m = /^#L(\d+)(?:-L(\d+))?$/.exec(location.hash);
    if (!m) return;
    const a = +m[1],
      b = +(m[2] || m[1]);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) $("#L" + i)?.classList.add("hl");
    $("#L" + a)?.scrollIntoView({ block: "center" });
  }
  let lastLine = null;
  document.addEventListener("click", (e) => {
    const a = e.target.closest("td.ln a");
    if (!a || !a.getAttribute("href")?.startsWith("#L")) return;
    e.preventDefault();
    const n = +a.getAttribute("href").slice(2);
    const h = e.shiftKey && lastLine ? `#L${Math.min(lastLine, n)}-L${Math.max(lastLine, n)}` : `#L${n}`;
    lastLine = n;
    history.replaceState(null, "", h);
    markLines();
  });

  // ---------------------------------------------------------------- generic behaviours
  document.addEventListener("click", async (e) => {
    // prompt cards: tabs switch the visible prompt and what the Copy button copies
    const tab = e.target.closest("[data-prompts] [data-prompt]");
    if (tab) {
      const card = tab.closest("[data-prompts]");
      card.querySelectorAll("[data-prompt]").forEach((t) => {
        t.classList.toggle("on", t === tab);
        t.setAttribute("aria-selected", t === tab ? "true" : "false");
      });
      card.querySelectorAll("[data-prompt-body]").forEach((b) => (b.hidden = b.dataset.promptBody !== tab.dataset.prompt));
      const body = card.querySelector(`[data-prompt-body="${tab.dataset.prompt}"]`);
      const btn = card.querySelector("[data-prompt-copy]");
      if (body && btn) btn.dataset.copy = body.textContent;
      return;
    }
    const copy = e.target.closest("[data-copy]");
    if (copy) {
      e.preventDefault();
      let ok = false;
      try {
        await navigator.clipboard.writeText(copy.dataset.copy);
        ok = true;
      } catch {
        // fallback for browsers/contexts without the async clipboard API
        const ta = document.createElement("textarea");
        ta.value = copy.dataset.copy;
        ta.setAttribute("readonly", "");
        ta.style.cssText = "position:fixed;top:0;left:0;opacity:0;font-size:16px";
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, ta.value.length);
        try {
          ok = document.execCommand("copy");
        } catch {}
        ta.parentNode.removeChild(ta);
      }
      // keep the original label across quick repeated clicks
      if (copy._orig === undefined) copy._orig = copy.innerHTML;
      clearTimeout(copy._t);
      copy.innerHTML = ok ? (copy.dataset.copied ? "✓ " + esc(copy.dataset.copied) : "✓") : "Select and copy";
      copy._t = setTimeout(() => {
        copy.innerHTML = copy._orig;
        copy._orig = undefined;
      }, 1500);
      return;
    }
    const tog = e.target.closest("[data-toggle]");
    if (tog) {
      const el = $(tog.dataset.toggle);
      if (el) el.style.display = el.style.display === "none" ? "" : "none";
      return;
    }
    const ec = e.target.closest("[data-edit-comment]");
    if (ec) {
      e.preventDefault();
      const f = $("#edit-" + ec.dataset.editComment);
      if (f) {
        f.style.display = "";
        f.previousElementSibling && (f.previousElementSibling.style.display = "none");
        ec.closest("details")?.removeAttribute("open");
      }
      return;
    }
    // close dropdowns when clicking outside
    $$("details.dropdown[open]").forEach((d) => {
      if (!d.contains(e.target)) d.removeAttribute("open");
    });
  });
  document.addEventListener("submit", (e) => {
    const f = e.target.closest("form[data-confirm]");
    if (f && !confirm(f.dataset.confirm)) e.preventDefault();
  });
  $$("form[data-autosubmit]").forEach((f) =>
    f.addEventListener("change", (e) => {
      if (e.target.matches("input[type=text],textarea")) return;
      f.requestSubmit ? f.requestSubmit() : f.submit();
    }),
  );
  $$("textarea[data-tab-indent]").forEach((t) =>
    t.addEventListener("keydown", (e) => {
      if (e.key !== "Tab" || e.shiftKey) return;
      e.preventDefault();
      const s = t.selectionStart;
      t.setRangeText(t.value.includes("\t") ? "\t" : "  ", s, t.selectionEnd, "end");
    }),
  );
  $$("[data-filter-list]").forEach((inp) => {
    const list = $(inp.dataset.filterList);
    inp.addEventListener("input", () => {
      const q = inp.value.toLowerCase();
      $$("[data-filter-text]", list).forEach((el) => (el.style.display = el.dataset.filterText.toLowerCase().includes(q) ? "" : "none"));
    });
  });

  // ---------------------------------------------------------------- markdown editor
  $$("[data-md-editor]").forEach((ed) => {
    const ta = $("textarea", ed);
    const pv = $(".preview", ed);
    $$(".write-tabs button", ed).forEach((b) =>
      b.addEventListener("click", async () => {
        $$(".write-tabs button", ed).forEach((x) => x.classList.toggle("on", x === b));
        if (b.dataset.tab === "preview") {
          pv.innerHTML = "<span class='muted'>Rendering…</span>";
          ta.style.display = "none";
          pv.style.display = "";
          const m = /^\/(?:p\/)?([^/]+)\/([^/]+)/.exec(location.pathname);
          try {
            const r = await api("/api/v1/markdown", { method: "POST", body: JSON.stringify({ text: ta.value, repo: m ? `${m[1]}/${m[2]}` : undefined }) });
            pv.innerHTML = r.html || "<em class='muted'>Nothing to preview</em>";
            highlightBlobs();
          } catch (err) {
            pv.textContent = "Preview failed: " + err.message;
          }
        } else {
          ta.style.display = "";
          pv.style.display = "none";
          ta.focus();
        }
      }),
    );
    ta.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") ta.form?.requestSubmit();
    });
  });

  // ---------------------------------------------------------------- ref selector
  $$("[data-ref-selector]").forEach((d) => {
    const menu = $("[data-ref-menu]", d);
    let loaded = false;
    d.addEventListener("toggle", async () => {
      if (!d.open || loaded) return;
      loaded = true;
      const base = menu.dataset.base;
      const list = $("[data-ref-list]", menu);
      try {
        const [branches, tags] = await Promise.all([api(apiBase(base) + "/branches"), api(apiBase(base) + "/tags")]);
        const kind = menu.dataset.kind;
        const path = menu.dataset.path ? "/" + menu.dataset.path.split("/").map(encodeURIComponent).join("/") : "";
        const enc = (n) => n.split("/").map(encodeURIComponent).join("/");
        const item = (n, extra) => `<a href="${base}/${kind}/${enc(n)}${path}" data-name="${esc(n)}" class="${n === menu.dataset.current ? "sel" : ""}">${esc(n)}${extra || ""}</a>`;
        list.innerHTML =
          `<div class="mh">Branches</div>` +
          branches.map((b) => item(b.name, (b.default ? " <span class='badge'>default</span>" : "") + (b.private ? " <span class='badge lock'>private</span>" : ""))).join("") +
          (tags.length ? `<hr><div class="mh">Tags</div>` + tags.map((t) => item(t.name)).join("") : "");
      } catch (e) {
        list.innerHTML = `<div class="mh">Failed to load: ${esc(e.message)}</div>`;
      }
      $("[data-ref-filter]", menu).focus();
    });
    $("[data-ref-filter]", menu)?.addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase();
      $$("a[data-name]", menu).forEach((a) => (a.style.display = a.dataset.name.toLowerCase().includes(q) ? "" : "none"));
    });
  });

  // ---------------------------------------------------------------- last commit per tree entry
  $$("table[data-last-commits]").forEach(async (t) => {
    try {
      const r = await api(t.dataset.lastCommits);
      $$("tr[data-name]", t).forEach((tr) => {
        const info = r[tr.dataset.name];
        if (!info) return;
        const msg = $("td.msg", tr);
        msg.innerHTML = `<a href="${t.dataset.commitBase}${info.oid}" title="${esc(info.summary)}">${esc(info.summary)}</a>`;
        const age = $("td.age", tr);
        age.innerHTML = `<span title="${esc(age.textContent)}">${timeAgo(info.time)}</span>`;
      });
    } catch {}
  });

  // ---------------------------------------------------------------- file finder
  const finder = $("#finder");
  let finderFiles = null,
    finderBase = "",
    finderSel = 0;
  async function openFinder(btn) {
    finderBase = btn.dataset.finderBase;
    finder.classList.add("on");
    const inp = $("#finder-input");
    inp.value = "";
    inp.focus();
    if (!finderFiles) {
      $("#finder-res").innerHTML = "<a>Loading…</a>";
      try {
        finderFiles = (await api(btn.dataset.finder)).files;
      } catch (e) {
        finderFiles = [];
      }
    }
    renderFinder("");
  }
  function score(q, s) {
    s = s.toLowerCase();
    let i = 0,
      sc = 0,
      last = -1;
    for (const ch of q) {
      const j = s.indexOf(ch, i);
      if (j < 0) return -1;
      sc += j === last + 1 ? 2 : 1;
      last = j;
      i = j + 1;
    }
    return sc - s.length / 100;
  }
  function renderFinder(q) {
    q = q.toLowerCase();
    const list = (finderFiles || [])
      .map((f) => [f, q ? score(q, f) : 0])
      .filter((x) => x[1] >= 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 50);
    finderSel = 0;
    $("#finder-res").innerHTML = list.map(([f], i) => `<a href="${finderBase}${f.split("/").map(encodeURIComponent).join("/")}" class="${i === 0 ? "on" : ""}">${esc(f)}</a>`).join("") || "<a class='muted'>No matching files</a>";
  }
  if (finder) {
    $("#finder-input").addEventListener("input", (e) => renderFinder(e.target.value));
    $("#finder-input").addEventListener("keydown", (e) => {
      const items = $$("#finder-res a");
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        items[finderSel]?.classList.remove("on");
        finderSel = Math.max(0, Math.min(items.length - 1, finderSel + (e.key === "ArrowDown" ? 1 : -1)));
        items[finderSel]?.classList.add("on");
        items[finderSel]?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        const a = items[finderSel];
        if (a?.href) location.href = a.href;
      } else if (e.key === "Escape") finder.classList.remove("on");
    });
    finder.addEventListener("click", (e) => {
      if (e.target === finder) finder.classList.remove("on");
    });
  }
  document.addEventListener("click", (e) => {
    const b = e.target.closest("[data-finder]");
    if (b) openFinder(b);
  });
  document.addEventListener("keydown", (e) => {
    if (e.target.matches("input,textarea,select") || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "t") {
      const b = $("[data-finder]");
      if (b) {
        e.preventDefault();
        openFinder(b);
      }
    } else if (e.key === "/") {
      const s = $(".search input");
      if (s) {
        e.preventDefault();
        s.focus();
      }
    }
  });

  // ---------------------------------------------------------------- kanban board
  const board = $("[data-board]");
  if (board && board.dataset.board) {
    let dragged = null;
    let origin = null;
    let dropped = false;
    board.addEventListener("dragstart", (e) => {
      const card = e.target.closest(".card");
      if (!card) return;
      dragged = card;
      origin = { parent: card.parentNode, next: card.nextSibling };
      dropped = false;
      card.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    board.addEventListener("dragend", () => {
      if (dragged) {
        dragged.classList.remove("dragging");
        // drag cancelled (Esc, dropped outside): put the card back where it was
        if (!dropped && origin) origin.parent.insertBefore(dragged, origin.next);
      }
      // forget the card, so a later drag of a file or link cannot move it
      dragged = null;
      origin = null;
      $$(".bcol-body.over", board).forEach((c) => c.classList.remove("over"));
    });
    $$(".bcol-body", board).forEach((col) => {
      col.addEventListener("dragover", (e) => {
        if (!dragged) return;
        e.preventDefault();
        col.classList.add("over");
        const after = $$(".card:not(.dragging)", col).find((c) => e.clientY < c.getBoundingClientRect().top + c.offsetHeight / 2);
        const form = $(".quick-add", col);
        if (after) col.insertBefore(dragged, after);
        else if (form) col.insertBefore(dragged, form);
        else col.appendChild(dragged);
      });
      col.addEventListener("dragleave", () => col.classList.remove("over"));
      col.addEventListener("drop", (e) => {
        e.preventDefault();
        col.classList.remove("over");
        if (dragged) {
          dropped = true;
          persistMove(dragged, col);
        }
      });
    });
    // persist a card's new column + position (after it was placed in the DOM)
    async function persistMove(card, col) {
      const prev = card.previousElementSibling?.classList.contains("card") ? +card.previousElementSibling.dataset.position : null;
      const next = card.nextElementSibling?.classList.contains("card") ? +card.nextElementSibling.dataset.position : null;
      let pos = prev != null && next != null ? (prev + next) / 2 : prev != null ? prev + 1 : next != null ? next - 1 : Date.now() / 1000;
      card.dataset.position = pos;
      try {
        await api(`${board.dataset.board}/issues/${card.dataset.number}/move`, { method: "POST", body: JSON.stringify({ status: col.dataset.status, position: pos }) });
        $$(".bcol", board).forEach((c) => {
          const n = $$(".card", c).length;
          const cnt = $(".counter", c);
          if (cnt) cnt.textContent = n;
        });
        const icon = card.querySelector(".state-icon");
        if (icon) {
          const closed = col.dataset.status === "done";
          icon.classList.toggle("closed", closed);
          icon.classList.toggle("open", !closed);
        }
      } catch (err) {
        alert("Could not move issue: " + err.message);
        location.reload();
      }
    }
    // touch screens: drag and drop is unreliable there, so every card gets a "Move to…" picker
    if (matchMedia("(hover: none)").matches) {
      const cols = $$(".bcol", board).map((c) => ({ body: $(".bcol-body", c), label: $(".bcol-head", c).textContent.replace(/\d+\s*$/, "").trim() }));
      const addPicker = (card) => {
        const old = $(".card-move", card);
        if (old) old.parentNode.removeChild(old);
        const sel = document.createElement("select");
        sel.className = "card-move";
        sel.setAttribute("aria-label", "Move to column");
        const cur = card.closest(".bcol-body");
        sel.innerHTML = `<option value="">Move to…</option>` + cols.filter((c) => c.body !== cur).map((c) => `<option value="${esc(c.body.dataset.status)}">${esc(c.label)}</option>`).join("");
        sel.addEventListener("change", async () => {
          const target = cols.find((c) => c.body.dataset.status === sel.value)?.body;
          if (!target) return;
          const form = $(".quick-add", target);
          if (form) target.insertBefore(card, form);
          else target.appendChild(card);
          await persistMove(card, target);
          addPicker(card);
          card.scrollIntoView({ behavior: "smooth", inline: "start", block: "nearest" });
        });
        $(".cm", card)?.appendChild(sel);
      };
      $$(".card[draggable=true]", board).forEach(addPicker);
    }
  }

  // ---------------------------------------------------------------- inline MR comments
  const mrc = $("[data-mr-comments]");
  if (mrc && mrc.dataset.mrComments) {
    mrc.addEventListener("click", (e) => {
      const b = e.target.closest(".addc");
      if (!b) return;
      const tr = b.closest("tr");
      if (tr.nextElementSibling?.classList.contains("inline-form")) return;
      const path = b.closest("table").dataset.path;
      const row = document.createElement("tr");
      row.className = "inline inline-form";
      row.innerHTML = `<td colspan="4"><form method="post" action="${mrc.dataset.mrComments}"><input type="hidden" name="path" value="${esc(path)}"><input type="hidden" name="line" value="${b.dataset.line}"><input type="hidden" name="side" value="${b.dataset.side}"><textarea name="body" required placeholder="Comment on line ${b.dataset.line}" style="min-height:80px"></textarea><div class="row mt8"><button class="btn primary sm" type="submit">Add comment</button><button class="btn sm" type="button" data-cancel>Cancel</button></div></form></td>`;
      tr.after(row);
      $("textarea", row).focus();
      $("[data-cancel]", row).addEventListener("click", () => row.remove());
    });
  }

  window.addEventListener("hashchange", markLines);
  const init = () => {
    highlightBlobs();
    markLines();
  };
  if (window.hljs) init();
  else window.addEventListener("load", init);
})();
