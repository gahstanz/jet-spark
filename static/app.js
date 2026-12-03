/* Jet Spark front end: explorer tree, SQL consoles, result grids, table editor, dialogs. */
"use strict";

// ============================================================ utilities
const $ = (sel, root = document) => root.querySelector(sel);

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-Jet-Spark": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return data;
}
// API calls scoped to the current workspace.
function wapi(method, path, body) {
  const p = api(method, `/api/w/${S.wid}${path}`, body);
  // Anything that touches a data source can connect or disconnect it: refresh the status dots.
  if (/^\/connections\/(?!status)[^/?]+\//.test(path)) p.finally(() => refreshConnStatus()).catch(() => {});
  return p;
}

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "style") e.style.cssText = v;
    else if (k === "dataset") Object.assign(e.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
    else if (k in e && typeof v !== "string") e[k] = v;
    else e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) e.append(k instanceof Node ? k : String(k));
  return e;
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => new Date().toLocaleTimeString();

function toast(msg, kind = "") {
  const t = el("div", { class: `toast ${kind}` }, msg);
  $("#toasts").append(t);
  setTimeout(() => t.remove(), kind === "error" ? 9000 : 3500);
}
function setStatus(s) { $("#status").textContent = s || ""; }

async function download(name, text, mime = "text/plain") {
  // In the desktop app, show a native Save dialog. Embedded windows don't handle browser downloads.
  if (window.pywebview?.api?.save_file) {
    try {
      const path = await window.pywebview.api.save_file(name, text);
      if (path) toast(`Saved ${path}`, "ok");
    } catch (e) { toast(`Couldn't save the file: ${e.message || e}`, "error"); }
    return;
  }
  const a = el("a", { href: URL.createObjectURL(new Blob([text], { type: mime })), download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
async function copyText(s) {
  try { await navigator.clipboard.writeText(s); toast("Copied to clipboard", "ok"); }
  catch { toast("Clipboard is not available", "error"); }
}

function dragSplitter(handle, onMove, onEnd) {
  handle.addEventListener("mousedown", e => {
    e.preventDefault();
    const move = ev => onMove(ev);
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
      onEnd && onEnd();
    };
    document.body.style.cursor = getComputedStyle(handle).cursor;
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}

// ============================================================ app state
const S = {
  drivers: {},
  conns: [],
  meta: {},        // cid -> {default, dialect, schemas, version}
  completion: {},  // "cid|schema" -> Promise<{tables}>
  tabs: [],
  active: null,
  wid: null,         // current workspace id
  workspaces: [],
  folders: [],       // [{id, name, path, builtin, missing}]
  fileBindings: {},  // "folder:path" -> {cid, schema}
};
// Older versions kept consoles in localStorage; they're imported once, then removed.
const LS_CONSOLES = "jetspark.consoles", LS_ACTIVE = "jetspark.activeConsole";
const bindingKey = (folder, path) => `${folder}:${path}`;
const baseName = p => p.split("/").pop();
const folderById = id => S.folders.find(f => f.id === id);

/* A ref names a data source in a particular database on its server: "cid~<database>" (the database is
   URL-encoded twice so it stays one path segment). A plain "cid" means the data source's own database. */
const dbRef = (cid, db) => cid && db ? `${cid}~${encodeURIComponent(encodeURIComponent(db))}` : cid;
function refParts(ref) {
  const i = (ref || "").indexOf("~");
  return i < 0 ? [ref || null, null] : [ref.slice(0, i), decodeURIComponent(decodeURIComponent(ref.slice(i + 1)))];
}
const connById = ref => { const cid = refParts(ref)[0]; return S.conns.find(c => c.id === cid); };
const MULTI_DB = new Set(["postgresql", "mssql"]);  // dialects whose servers hold several databases
const TYPE_DIALECT = { postgresql: "postgresql", mysql: "mysql", sqlite: "sqlite", mssql: "mssql" };
const TYPE_ICON = { postgresql: "🐘", mysql: "🐬", sqlite: "🪶", mssql: "🗄️", custom: "🔌" };
const MODES = { postgresql: "text/x-pgsql", mysql: "text/x-mysql", mariadb: "text/x-mariadb", sqlite: "text/x-sqlite",
  mssql: "text/x-mssql", oracle: "text/x-plsql" };

function dialectOf(cid) {
  if (S.meta[cid]) return S.meta[cid].dialect;
  const c = connById(cid);
  return c ? TYPE_DIALECT[c.type] || "" : "";
}
const modeFor = d => MODES[d] || "text/x-sql";

async function loadMeta(cid, force = false) {
  if (!force && S.meta[cid]) return S.meta[cid];
  S.meta[cid] = await wapi("GET", `/connections/${cid}/schemas`);
  // Consoles reopened at startup wait, disconnected, until their data source is used.
  for (const t of S.tabs) if (t.kind === "console" && t.offline && t.ref === cid) t.goOnline();
  return S.meta[cid];
}

// ---- which data sources hold a live connection (green dot in the explorer and the console toolbar)
const ConnStatus = {
  live: new Set(),
  async refresh() {
    if (!S.wid) return;
    try { this.live = new Set(Object.keys(await api("GET", `/api/w/${S.wid}/connections/status`))); } catch { return; }
    this.paint();
  },
  paint() {
    for (const [key, n] of Tree.registry) if (key.startsWith("c|") && n.stat) paintStatusDot(n.stat, this.live.has(key.slice(2)));
    for (const t of S.tabs) if (t.kind === "console") t.paintConnState();
  },
};
function paintStatusDot(dot, on) {
  dot.classList.toggle("on", on);
  dot.title = on ? "Connected" : "Not connected";
}
const refreshConnStatus = debounce(() => ConnStatus.refresh(), 250);
setInterval(() => { if (!document.hidden) ConnStatus.refresh(); }, 10000);  // notices dropped connections
function loadCompletion(cid, schema, force = false) {
  const key = `${cid}|${schema || ""}`;
  if (force || !S.completion[key]) {
    S.completion[key] = wapi("GET", `/connections/${cid}/completion?schema=${encodeURIComponent(schema || "")}`)
      .catch(e => { delete S.completion[key]; throw e; });
  }
  return S.completion[key];
}
async function loadConnections() {
  S.conns = await wapi("GET", "/connections");
  for (const t of S.tabs) t.onConnectionsChanged && t.onConnectionsChanged();
}

const RESERVED = new Set(("user order group select table from where key index desc asc column check default limit offset " +
  "primary references values join on case when end all and or not null to as by into").split(" "));
function quoteIdent(dialect, name) {
  if (/^[a-z_][a-z0-9_]*$/.test(name) && !RESERVED.has(name)) return name;
  if (dialect === "mysql" || dialect === "mariadb") return "`" + name.replace(/`/g, "``") + "`";
  if (dialect === "mssql") return "[" + name.replace(/]/g, "]]") + "]";
  return '"' + name.replace(/"/g, '""') + '"';
}
function qualifiedName(cid, schema, name) {
  const d = dialectOf(cid), m = S.meta[cid];
  const q = quoteIdent(d, name);
  return schema && m && schema !== m.default ? `${quoteIdent(d, schema)}.${q}` : q;
}
function selectSql(cid, schema, name, n = 100) {
  const d = dialectOf(cid), t = qualifiedName(cid, schema, name);
  if (d === "mssql") return `SELECT TOP ${n} *\nFROM ${t};`;
  if (d === "oracle") return `SELECT *\nFROM ${t}\nFETCH FIRST ${n} ROWS ONLY;`;
  return `SELECT *\nFROM ${t}\nLIMIT ${n};`;
}

// ============================================================ SQL statement splitter
/* Splits a script into statements on top-level ';'. Skips strings, quoted
   identifiers, comments, PostgreSQL $$ blocks and SQL Server GO lines.
   Returns [{start, end, text}] in source offsets. Comment-only chunks are dropped. */
function splitSql(src, dialect = "") {
  const out = [], n = src.length;
  let start = 0, i = 0, hasCode = false;
  const pg = dialect === "postgresql" || dialect === "";
  const backslash = dialect === "mysql" || dialect === "mariadb";
  const push = (end, next) => {
    if (hasCode) {
      let s = start, e = end;
      while (s < e && /\s/.test(src[s])) s++;
      while (e > s && /\s/.test(src[e - 1])) e--;
      out.push({ start: s, end: e, text: src.slice(s, e) });
    }
    start = next; hasCode = false;
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (dialect === "mssql" && (i === 0 || src[i - 1] === "\n")) {
      const m = /^[ \t]*go[ \t]*(?:\r?\n|$)/i.exec(src.slice(i, i + 40));
      if (m) { push(i, i + m[0].length); i += m[0].length; continue; }
    }
    if (c === "-" && d === "-") { const j = src.indexOf("\n", i); i = j < 0 ? n : j + 1; continue; }
    if (c === "#" && backslash) { const j = src.indexOf("\n", i); i = j < 0 ? n : j + 1; continue; }
    if (c === "/" && d === "*") { const j = src.indexOf("*/", i + 2); i = j < 0 ? n : j + 2; continue; }
    if (c === "'" || c === '"' || c === "`") {
      hasCode = true; i++;
      while (i < n) {
        if (backslash && src[i] === "\\") { i += 2; continue; }
        if (src[i] === c) { if (src[i + 1] === c) { i += 2; continue; } i++; break; }
        i++;
      }
      continue;
    }
    if (c === "[" && dialect === "mssql") { hasCode = true; const j = src.indexOf("]", i); i = j < 0 ? n : j + 1; continue; }
    if (c === "$" && pg) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i, i + 64));
      if (m) {
        hasCode = true;
        const j = src.indexOf(m[0], i + m[0].length);
        i = j < 0 ? n : j + m[0].length;
        continue;
      }
    }
    if (c === ";") { push(i, i + 1); i++; continue; }
    if (!/\s/.test(c)) hasCode = true;
    i++;
  }
  push(n, n);
  return out;
}
/* True for an UPDATE or DELETE with no top-level WHERE clause, which changes every row.
   Comments, strings and quoted names are blanked out first, and so are parenthesised parts,
   so a WHERE inside a subquery doesn't count. */
const SQL_NOISE = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|\$\$[\s\S]*?\$\$/g;
const SQL_NOISE_MYSQL = /--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\]|'')*'|"(?:\\.|[^"\\]|"")*"|`[^`]*`/g;
function unsafeStatement(sql, dialect = "") {
  let code = sql.replace(dialect === "mysql" || dialect === "mariadb" ? SQL_NOISE_MYSQL : SQL_NOISE, " "), prev;
  do { prev = code; code = code.replace(/\([^()]*\)/g, " "); } while (code !== prev);
  const words = (code.match(/[a-z_]+/gi) || []).map(w => w.toLowerCase());
  let verb = words[0];
  if (verb === "with") verb = words.find(w => ["select", "insert", "update", "delete", "merge"].includes(w));
  return (verb === "update" || verb === "delete") && !words.includes("where");
}
function statementAt(stmts, idx) {
  for (const s of stmts) if (idx >= s.start && idx <= s.end + 1) return s;
  let best = null;
  for (const s of stmts) if (s.end <= idx) best = s;
  return best || stmts[0] || null;
}

// ============================================================ editor wrapper (CodeMirror, or a textarea fallback)
class Editor {
  constructor(host, { value = "", mode = "text/x-sql", readOnly = false, keys = {}, onChange } = {}) {
    this.host = host;
    if (window.CodeMirror) {
      const k = fn => () => { fn(); };
      const extra = {
        "Ctrl-Space": "autocomplete", "Ctrl-/": "toggleComment", "Cmd-/": "toggleComment",
        Tab: cm => cm.somethingSelected() ? cm.indentSelection("add") : cm.replaceSelection("    "),
        "Shift-Tab": cm => cm.indentSelection("subtract"),
      };
      if (keys.run) Object.assign(extra, { "Ctrl-Enter": k(keys.run), "Cmd-Enter": k(keys.run) });
      if (keys.runAll) Object.assign(extra, { "Shift-Ctrl-Enter": k(keys.runAll), "Shift-Cmd-Enter": k(keys.runAll) });
      if (keys.format) Object.assign(extra, { "Ctrl-Alt-L": k(keys.format), "Cmd-Alt-L": k(keys.format) });
      this.cm = CodeMirror(host, {
        value, mode, theme: "darcula", lineNumbers: true, matchBrackets: true, autoCloseBrackets: !readOnly,
        styleActiveLine: true, indentUnit: 4, tabSize: 4, readOnly, extraKeys: extra,
        hintOptions: { completeSingle: false, tables: {} },
      });
      if (onChange) this.cm.on("change", onChange);
      this.cm.on("inputRead", (cm, ch) => {
        if (ch.origin !== "+input" || !/^[\w.]$/.test(ch.text[0] || "")) return;
        const tok = cm.getTokenAt(cm.getCursor());
        if (/string|comment/.test(tok.type || "")) return;
        if (ch.text[0] === "." || tok.string.length >= 2) cm.showHint({ completeSingle: false });
      });
    } else {
      this.ta = el("textarea", { class: "fallback-editor", spellcheck: false, readOnly });
      this.ta.value = value;
      this.ta.addEventListener("keydown", e => {
        const mod = e.ctrlKey || e.metaKey;
        if (mod && e.key === "Enter") { e.preventDefault(); (e.shiftKey ? keys.runAll : keys.run)?.(); }
      });
      if (onChange) this.ta.addEventListener("input", onChange);
      host.append(this.ta);
    }
  }
  value() { return this.cm ? this.cm.getValue() : this.ta.value; }
  setValue(v) { this.cm ? this.cm.setValue(v) : (this.ta.value = v); }
  hasSelection() { return this.cm ? this.cm.somethingSelected() : this.ta.selectionStart !== this.ta.selectionEnd; }
  selection() { return this.cm ? this.cm.getSelection() : this.ta.value.slice(this.ta.selectionStart, this.ta.selectionEnd); }
  selectionStart() { return this.cm ? this.cm.indexFromPos(this.cm.getCursor("from")) : this.ta.selectionStart; }
  cursorIndex() { return this.cm ? this.cm.indexFromPos(this.cm.getCursor()) : this.ta.selectionStart; }
  replaceSelection(t) {
    if (this.cm) this.cm.replaceSelection(t);
    else this.ta.setRangeText(t, this.ta.selectionStart, this.ta.selectionEnd, "end");
  }
  appendText(t) {
    const v = this.value();
    const add = (v && !v.endsWith("\n") ? "\n\n" : v ? "\n" : "") + t;
    if (this.cm) {
      const end = this.cm.posFromIndex(v.length);
      this.cm.replaceRange(add, end);
      this.cm.setCursor(this.cm.posFromIndex(v.length + add.length));
    } else { this.ta.value = v + add; }
  }
  mark(start, end) {
    if (!this.cm) return () => {};
    const m = this.cm.markText(this.cm.posFromIndex(start), this.cm.posFromIndex(end), { className: "cm-running-stmt" });
    return () => m.clear();
  }
  setMode(m) { this.cm && this.cm.setOption("mode", m); }
  setTables(tables) { this.cm && this.cm.setOption("hintOptions", { completeSingle: false, tables }); }
  focus() { this.cm ? this.cm.focus() : this.ta.focus(); }
  refresh() { this.cm && this.cm.refresh(); }
}

// ============================================================ context menu & modals
const ctx = $("#ctxmenu");
function showMenu(x, y, items) {
  ctx.innerHTML = "";
  for (const it of items) {
    if (!it) continue;
    if (it === "-") { ctx.append(el("div", { class: "msep" })); continue; }
    ctx.append(el("div", {
      class: "mi" + (it.disabled ? " disabled" : ""),
      onclick: () => { hideMenu(); it.action(); },
    }, el("span", {}, it.label), it.key ? el("span", { class: "k" }, it.key) : null));
  }
  ctx.hidden = false;
  const r = ctx.getBoundingClientRect();
  ctx.style.left = Math.min(x, innerWidth - r.width - 4) + "px";
  ctx.style.top = Math.min(y, innerHeight - r.height - 4) + "px";
}
function hideMenu() { ctx.hidden = true; }
document.addEventListener("mousedown", e => { if (!ctx.contains(e.target)) hideMenu(); });
window.addEventListener("blur", hideMenu);

function modal(title, body, buttons = [], { left = null, cls = "" } = {}) {
  const close = () => { back.remove(); document.removeEventListener("keydown", onKey, true); };
  const onKey = e => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  const foot = el("div", { class: "mfoot" }, left ? el("div", { class: "left" }, left) : null,
    buttons.map(b => el("button", { class: b.class || "", onclick: () => b.onClick(close) }, b.label)));
  const back = el("div", { class: "modal-back", onmousedown: e => { if (e.target === back) close(); } },
    el("div", { class: `modal ${cls}` }, el("h2", {}, title), el("div", { class: "mbody" }, body), foot));
  $("#modalRoot").append(back);
  document.addEventListener("keydown", onKey, true);
  return close;
}
function confirmDialog(title, message, okLabel = "OK", danger = false) {
  return new Promise(resolve => {
    modal(title, el("div", { style: "max-width:460px;white-space:pre-wrap" }, message), [
      { label: "Cancel", onClick: c => { c(); resolve(false); } },
      { label: okLabel, class: danger ? "primary danger" : "primary", onClick: c => { c(); resolve(true); } },
    ]);
  });
}
function choiceDialog(title, message, choices) {
  return new Promise(resolve => {
    modal(title, el("div", { style: "max-width:480px;white-space:pre-wrap" }, message),
      choices.map(ch => ({ label: ch.label, class: ch.class || "", onClick: c => { c(); resolve(ch.value); } })));
  });
}
function promptDialog(title, label, value = "") {
  return new Promise(resolve => {
    const inp = el("input", { value, style: "width:100%" });
    const close = modal(title, el("div", {}, el("div", { style: "margin-bottom:6px;color:var(--muted)" }, label), inp), [
      { label: "Cancel", onClick: c => { c(); resolve(null); } },
      { label: "OK", class: "primary", onClick: c => { c(); resolve(inp.value); } },
    ]);
    inp.addEventListener("keydown", e => { if (e.key === "Enter") { close(); resolve(inp.value); } });
    setTimeout(() => { inp.focus(); inp.select(); });
  });
}
function showValue(v, title = "Value") {
  let text = v == null ? "NULL" : String(v);
  const pre = el("pre", { class: "value" }, text);
  const buttons = [{ label: "Copy", onClick: () => copyText(text) }, { label: "Close", class: "primary", onClick: c => c() }];
  try {
    const j = JSON.parse(text);
    if (j && typeof j === "object") buttons.unshift({ label: "Format JSON", onClick: () => { text = JSON.stringify(j, null, 2); pre.textContent = text; } });
  } catch { /* not JSON */ }
  modal(title, pre, buttons, { left: `${text.length.toLocaleString()} characters` });
}

// ============================================================ result grid
function cellText(v) {
  if (v === undefined) return "<default>";
  if (v === null) return "<null>";
  let s = typeof v === "string" ? v : String(v);
  if (s.length > 300) s = s.slice(0, 300) + "…";
  return s.replace(/\r?\n/g, "⏎");
}
const cmpValues = (a, b) => {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
};
const csvField = v => {
  if (v == null) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const toCSV = (cols, rows) => [cols.map(csvField).join(","), ...rows.map(r => r.map(csvField).join(","))].join("\r\n");
const toTSV = rows => rows.map(r => r.map(v => v == null ? "" : String(v).replace(/[\t\r\n]+/g, " ")).join("\t")).join("\n");
const toJSON = (cols, rows) => JSON.stringify(rows.map(r => Object.fromEntries(cols.map((c, i) => [c, r[i]]))), null, 2);

/* opts: columns [{name,type,pk}], rowCount(), getValue(r,c), rowClass(r), cellClass(r,c),
   canEdit(r,c), commitEdit(r,c,value), onSort(c) + sortState() for server sorting,
   rowNumberOffset(), contextItems(grid, r, c) */
class Grid {
  constructor(opts) {
    this.o = opts;
    this.wrap = el("div", { class: "grid-wrap", tabIndex: 0 });
    this.view = null; this.sort = null; this.sel = null; this.rowSel = new Set(); this.anchor = null;
    this.wrap.addEventListener("mousedown", e => this.onMouseDown(e));
    this.wrap.addEventListener("dblclick", e => this.onDblClick(e));
    this.wrap.addEventListener("keydown", e => this.onKey(e));
    this.wrap.addEventListener("contextmenu", e => this.onContext(e));
  }
  get cols() { return this.o.columns; }
  count() { return this.o.rowCount(); }
  value(r, c) { return this.o.getValue(r, c); }
  reset() { this.view = null; this.sel = null; this.rowSel.clear(); this.anchor = null; }

  buildView() {
    const n = this.count();
    this.view = [...Array(n).keys()];
    if (this.sort && !this.o.onSort) {
      const { c, desc } = this.sort;
      this.view.sort((a, b) => cmpValues(this.value(a, c), this.value(b, c)) * (desc ? -1 : 1));
    }
  }
  render() {
    const { scrollTop, scrollLeft } = this.wrap;
    if (!this.view || this.view.length !== this.count()) this.buildView();
    const cols = this.cols;
    if (!cols.length) { this.wrap.innerHTML = `<div class="grid-empty">No columns</div>`; return; }
    const sortState = this.o.onSort ? this.o.sortState() : this.sort;
    const head = cols.map((c, i) => {
      const arrow = sortState && sortState.c === i ? `<span class="sort">${sortState.desc ? "▼" : "▲"}</span>` : "";
      const ty = c.type ? `<span class="ty">${esc(String(c.type).toLowerCase().slice(0, 24))}</span>` : "";
      return `<th data-c="${i}" title="${esc(c.name)}${c.type ? " : " + esc(c.type) : ""}">${c.pk ? '<span class="pk">🔑</span>' : ""}${esc(c.name)}${ty}${arrow}</th>`;
    }).join("");
    const off = this.o.rowNumberOffset ? this.o.rowNumberOffset() : 0;
    const parts = [];
    this.view.forEach((r, vi) => {
      const rc = (this.o.rowClass ? this.o.rowClass(r) : "") + (this.rowSel.has(r) ? " rsel" : "");
      let h = `<tr data-r="${r}" class="${rc}"><td class="rn">${off + vi + 1}</td>`;
      for (let c = 0; c < cols.length; c++) {
        const v = this.value(r, c);
        let cls = v == null ? "null" : typeof v === "number" ? "num" : typeof v === "boolean" ? "bool" : "";
        if (this.o.cellClass) cls += " " + this.o.cellClass(r, c);
        if (this.sel && this.sel.r === r && this.sel.c === c) cls += " sel";
        h += `<td data-c="${c}" class="${cls}">${esc(cellText(v))}</td>`;
      }
      parts.push(h + "</tr>");
    });
    const empty = this.view.length ? "" : `<div class="grid-empty">No rows</div>`;
    this.wrap.innerHTML = `<table class="grid"><thead><tr><th class="rn"></th>${head}</tr></thead><tbody>${parts.join("")}</tbody></table>${empty}`;
    this.wrap.scrollTop = scrollTop; this.wrap.scrollLeft = scrollLeft;
  }
  td(r, c) { return this.wrap.querySelector(`tr[data-r="${r}"] td[data-c="${c}"]`); }
  select(r, c, scroll = true) {
    this.wrap.querySelector("td.sel")?.classList.remove("sel");
    this.sel = { r, c };
    const td = this.td(r, c);
    if (td) { td.classList.add("sel"); if (scroll) td.scrollIntoView({ block: "nearest", inline: "nearest" }); }
  }
  updateRowSel() {
    this.wrap.querySelectorAll("tr[data-r]").forEach(tr => tr.classList.toggle("rsel", this.rowSel.has(+tr.dataset.r)));
  }
  selectedRows() {
    if (this.rowSel.size) return this.view.filter(r => this.rowSel.has(r));
    return this.sel ? [this.sel.r] : [];
  }
  hit(e) {
    const td = e.target.closest("td"), th = e.target.closest("th");
    const tr = e.target.closest("tr[data-r]");
    return { td, th, r: tr ? +tr.dataset.r : null, c: td && td.dataset.c != null ? +td.dataset.c : null };
  }
  onMouseDown(e) {
    if (e.target.closest("input")) return;
    const { td, th, r, c } = this.hit(e);
    if (th && th.dataset.c != null && e.button === 0) { this.headerClick(+th.dataset.c); return; }
    if (!td || r == null) return;
    if (td.classList.contains("rn")) {
      if (e.shiftKey && this.anchor != null) {
        const a = this.view.indexOf(this.anchor), b = this.view.indexOf(r);
        if (!e.ctrlKey) this.rowSel.clear();
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) this.rowSel.add(this.view[i]);
      } else if (e.ctrlKey || e.metaKey) {
        this.rowSel.has(r) ? this.rowSel.delete(r) : this.rowSel.add(r);
        this.anchor = r;
      } else {
        if (e.button === 2 && this.rowSel.has(r)) return;
        this.rowSel = new Set([r]); this.anchor = r;
      }
      this.updateRowSel();
      return;
    }
    if (c != null) {
      if (!(e.button === 2 && this.rowSel.has(r))) { this.rowSel.clear(); this.updateRowSel(); }
      this.select(r, c, false);
    }
  }
  headerClick(c) {
    if (this.o.onSort) { this.o.onSort(c); return; }
    if (!this.sort || this.sort.c !== c) this.sort = { c, desc: false };
    else if (!this.sort.desc) this.sort.desc = true;
    else this.sort = null;
    this.view = null; this.render();
  }
  onDblClick(e) {
    const { td, r, c } = this.hit(e);
    if (!td || c == null || r == null) return;
    if (this.o.canEdit && this.o.canEdit(r, c)) this.edit(r, c);
    else showValue(this.value(r, c), this.cols[c].name);
  }
  onKey(e) {
    if (e.target.tagName === "INPUT") return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "c") { e.preventDefault(); this.copySelection(); return; }
    if (mod && e.key.toLowerCase() === "a") { e.preventDefault(); this.rowSel = new Set(this.view); this.updateRowSel(); return; }
    if (!this.sel) return;
    const vi = this.view.indexOf(this.sel.r);
    const moves = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowRight: [0, 1], ArrowLeft: [0, -1], PageDown: [20, 0], PageUp: [-20, 0] };
    if (moves[e.key]) {
      e.preventDefault();
      const [dr, dc] = moves[e.key];
      const nvi = Math.max(0, Math.min(this.view.length - 1, vi + dr));
      const nc = Math.max(0, Math.min(this.cols.length - 1, this.sel.c + dc));
      this.rowSel.clear(); this.updateRowSel();
      this.select(this.view[nvi], nc);
    } else if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      if (this.o.canEdit && this.o.canEdit(this.sel.r, this.sel.c)) this.edit(this.sel.r, this.sel.c);
      else showValue(this.value(this.sel.r, this.sel.c), this.cols[this.sel.c].name);
    } else if (e.key === "Escape") { this.rowSel.clear(); this.updateRowSel(); }
  }
  copySelection() {
    const rows = this.rowSel.size ? this.selectedRows() : null;
    if (rows) copyText(toTSV(rows.map(r => this.cols.map((_, c) => this.value(r, c)))));
    else if (this.sel) { const v = this.value(this.sel.r, this.sel.c); copyText(v == null ? "" : String(v)); }
  }
  edit(r, c) {
    const td = this.td(r, c);
    if (!td) return;
    this.select(r, c);
    const orig = this.value(r, c);
    const origStr = orig == null ? "" : String(orig);
    const inp = el("input", { class: "cell-edit", value: origStr });
    td.textContent = ""; td.append(inp); inp.focus(); inp.select();
    let done = false;
    const finish = (commit, next) => {
      if (done) return;
      done = true;
      const val = inp.value;
      if (commit && val !== origStr) this.o.commitEdit(r, c, val);
      this.render();
      this.select(r, c);
      this.wrap.focus({ preventScroll: true });
      if (next && c + 1 < this.cols.length && this.o.canEdit(r, c + 1)) this.edit(r, c + 1);
    };
    inp.addEventListener("keydown", e => {
      if (e.key === "Enter") { e.preventDefault(); finish(true); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
      else if (e.key === "Tab") { e.preventDefault(); finish(true, true); }
    });
    inp.addEventListener("blur", () => finish(true));
  }
  onContext(e) {
    const { td, r, c } = this.hit(e);
    if (!td || r == null) return;
    e.preventDefault();
    const items = [];
    if (c != null) {
      items.push({ label: "Copy value", key: "Ctrl+C", action: () => { const v = this.value(r, c); copyText(v == null ? "" : String(v)); } });
      items.push({ label: "View value…", action: () => showValue(this.value(r, c), this.cols[c].name) });
    }
    items.push({ label: "Copy row(s) as TSV", action: () => copyText(toTSV(this.selectedRows().map(rr => this.cols.map((_, cc) => this.value(rr, cc))))) });
    items.push({ label: "Copy row(s) with header", action: () => {
      const rows = this.selectedRows().map(rr => this.cols.map((_, cc) => this.value(rr, cc)));
      copyText(toTSV([this.cols.map(x => x.name), ...rows]));
    } });
    if (this.o.contextItems) items.push("-", ...this.o.contextItems(this, r, c));
    showMenu(e.clientX, e.clientY, items);
  }
  allRows() { return (this.view || []).map(r => this.cols.map((_, c) => this.value(r, c))); }
}

// ============================================================ tabs
const Tabs = {
  add(tab) {
    S.tabs.push(tab);
    tab.header = el("div", {
      class: "tab",
      onmousedown: e => { if (e.button === 1) { e.preventDefault(); this.close(tab); } else if (e.button === 0) this.activate(tab); },
      ondblclick: () => tab.rename && tab.rename(),
      oncontextmenu: e => {
        e.preventDefault();
        showMenu(e.clientX, e.clientY, [
          tab.rename ? { label: "Rename…", action: () => tab.rename() } : null,
          { label: "Close", action: () => this.close(tab) },
          { label: "Close others", action: () => S.tabs.filter(t => t !== tab).forEach(t => this.close(t)) },
          { label: "Close all", action: () => [...S.tabs].forEach(t => this.close(t)) },
        ]);
      },
    }, tab.dot = el("span", { class: "dot" }), tab.titleEl = el("span", {}, tab.title),
    el("span", { class: "close", title: "Close", onmousedown: e => { e.stopPropagation(); if (e.button === 0) this.close(tab); } }, "×"));
    this.paintDot(tab);
    $("#tabbar").append(tab.header);
    $("#tabpanes").append(tab.el);
    $("#welcome").hidden = true;
    this.activate(tab);
    saveState();
  },
  paintDot(tab) {
    const c = connById(tab.cid);
    tab.dot.style.background = (c && c.color) || "transparent";
    const f = tab.file && folderById(tab.file.folder);
    const where = tab.file ? `${f ? f.name : "?"} / ${tab.file.path}\n` : "";
    tab.header.title = where + (c ? `${c.name}${tab.schema ? " · " + tab.schema : ""}` : "");
  },
  setTitle(tab, t) { tab.title = t; tab.titleEl.textContent = t; },
  activate(tab) {
    if (S.active === tab) return;
    for (const t of S.tabs) { t.el.classList.toggle("active", t === tab); t.header.classList.toggle("active", t === tab); }
    S.active = tab;
    tab.header.scrollIntoView({ block: "nearest", inline: "nearest" });
    tab.onShow && tab.onShow();
    if (tab.kind === "console") saveState();
  },
  async close(tab) {
    if (tab.canClose && !(await tab.canClose())) return;
    const i = S.tabs.indexOf(tab);
    if (i < 0) return;
    S.tabs.splice(i, 1);
    tab.header.remove(); tab.el.remove();
    tab.dispose && tab.dispose();
    if (S.active === tab) {
      S.active = null;
      const next = S.tabs[i] || S.tabs[i - 1];
      if (next) this.activate(next);
    }
    $("#welcome").hidden = S.tabs.length > 0;
    saveState();
  },
};

// ---- workspace state (open consoles, unsaved drafts, file bindings), stored in the workspace on the server
let stateReady = false;  // don't save until the saved state has been restored
function consoleState(t) {
  const o = { id: t.id, cid: t.cid, database: t.database, schema: t.schema, title: t.title, maxRows: t.maxRows, manual: t.manual };
  if (t.file) {
    o.file = { ...t.file };
    if (t.dirty) { o.draft = t.ed.value(); o.fileMeta = { ...t.fileMeta }; }
  } else {
    o.sql = t.ed.value();
  }
  return o;
}
function stateBody() {
  const consoles = S.tabs.filter(t => t.kind === "console");
  return {
    consoles: consoles.map(consoleState),
    activeTab: S.active && S.active.kind === "console" ? S.active.id : null,
    fileBindings: S.fileBindings,
  };
}
function persistState({ unloading = false } = {}) {
  if (!stateReady || !S.wid) return Promise.resolve();
  if (unloading) {  // keepalive lets the request finish while the page closes
    return fetch(`/api/w/${S.wid}/state`, { method: "PUT", keepalive: true,
      headers: { "Content-Type": "application/json", "X-Jet-Spark": "1" }, body: JSON.stringify(stateBody()) }).catch(() => {});
  }
  return wapi("PUT", "/state", stateBody()).catch(e => setStatus(`Couldn't save workspace state: ${e.message}`));
}
const saveState = debounce(() => persistState(), 500);
window.addEventListener("beforeunload", () => persistState({ unloading: true }));

// ---- uncommitted changes in manual-commit consoles
let leaving = false;  // the user already decided what to do with uncommitted changes
const pendingConsoles = () => S.tabs.filter(t => t.kind === "console" && t.txn.pending);
async function resolveAllPending(what) {
  for (const t of pendingConsoles()) if (!(await t.resolvePending(what))) return false;
  return true;
}
window.addEventListener("beforeunload", e => {  // in a browser tab: closing would roll them back
  if (!leaving && pendingConsoles().length) { e.preventDefault(); e.returnValue = ""; }
});
/* Called by the desktop app (desktop.py) when its window is closing. */
function desktopCloseInfo() {
  const ready = stateReady && !!S.wid;
  return JSON.stringify({ wid: ready ? S.wid : null, body: ready ? stateBody() : null, pending: pendingConsoles().length });
}
async function desktopQuit() {
  if (!(await resolveAllPending("quitting"))) return;
  leaving = true;
  await persistState();
  window.pywebview.api.quit();
}

// ============================================================ console tab
let consoleCounter = 0;
class ConsoleTab {
  /* file: {folder, path} makes this a file-backed console; fileMeta: {mtime, eol, bom} from the last read/save. */
  constructor({ id, cid, database = null, schema, title, sql = "", maxRows = 500, file = null, fileMeta = null, manual = false } = {}) {
    this.kind = "console";
    this.id = id || uid();
    const [realCid, refDb] = refParts(cid || null);  // cid may be a ref into another database
    this.cid = realCid || null;                       // the data source
    this.database = database || refDb || null;        // null: the data source's own database
    this.schema = schema || null;
    this.maxRows = maxRows;
    this.running = false;
    this.manual = !!manual;                 // manual commit mode
    this.txn = { open: false, pending: 0 };  // the session's transaction, as last reported by the server
    this.file = file;
    this.fileMeta = fileMeta || { mtime: null, eol: "\n", bom: false };
    this.dirty = false;
    const c = connById(this.cid);
    this.title = file ? baseName(file.path) : title || `${c ? c.name : "console"}${this.database ? "/" + this.database : ""} [${++consoleCounter}]`;
    this.build(sql);
    this.setConnection(this.cid, this.schema, true);
  }
  get ref() { return dbRef(this.cid, this.database); }  // what the API calls use
  build(sql) {
    const b = (label, title, fn, cls = "") => el("button", { class: cls, title, onclick: fn }, label);
    this.btnRun = b("▶ Execute", "Run the statement at the cursor, or the selection (Ctrl+Enter)", () => this.run("current"), "run");
    this.btnRunAll = b("▶▶ Run all", "Run every statement in the script (Ctrl+Shift+Enter)", () => this.run("all"));
    this.btnCancel = b("■ Cancel", "Cancel the running query", () => this.cancel());
    this.btnCancel.disabled = true;
    this.modeSel = el("select", {
      title: "Auto-commit: each statement is saved as soon as it runs.\nManual commit: changes stay in a transaction until you Commit or Roll back.",
      onchange: () => this.setManual(this.modeSel.value === "manual") },
      el("option", { value: "auto" }, "Auto-commit"), el("option", { value: "manual" }, "Manual commit"));
    this.modeSel.value = this.manual ? "manual" : "auto";
    this.btnCommit = b("✓ Commit", "Commit: save this console's changes to the database", () => this.endTxn(true));
    this.btnRollback = b("↶ Roll back", "Roll back: discard this console's uncommitted changes", () => this.endTxn(false));
    this.connSel = el("select", { onchange: () => this.changeConnection(this.connSel.value || null) });
    this.schemaSel = el("select", { onchange: () => this.setSchema(this.schemaSel.value), onmousedown: () => this.goOnline() });
    this.dbSel = el("select", { onchange: () => this.changeDatabase(this.dbSel.value), onmousedown: () => this.goOnline(),
      title: "Database on the data source's server" });
    this.dbLbl = el("label", {}, "Database");
    this.maxInp = el("input", { type: "number", min: 1, max: 100000, value: this.maxRows, style: "width:80px",
      title: "Maximum rows to fetch for each result", onchange: () => { this.maxRows = +this.maxInp.value || 500; saveState(); } });
    this.info = el("span", { class: "info" });
    const toolbar = el("div", { class: "ptoolbar" },
      this.btnRun, this.btnRunAll, this.btnCancel, el("span", { class: "sep" }),
      this.modeSel, this.btnCommit, this.btnRollback, el("span", { class: "sep" }),
      b("Format", "Reformat the SQL (Ctrl+Alt+L)", () => this.format()),
      b("💾 Save", "Save to the workspace (Ctrl+S)", () => this.save()),
      b("Save as…", "Save as a new file (Ctrl+Shift+S)", () => this.saveAs()),
      b("Download", "Download the script as a .sql file", () => download(this.file ? baseName(this.file.path) : `${this.title.replace(/[^\w.-]+/g, "_")}.sql`, this.ed.value(), "text/sql")),
      el("span", { class: "sep" }),
      el("label", {}, "Data source"), this.connDot = el("span", { class: "cstat" }), this.connSel, this.dbLbl, this.dbSel, el("label", {}, "Schema"), this.schemaSel,
      el("label", {}, "Max rows"), this.maxInp,
      b("⟲", "Reconnect: start a new session (drops temp tables and open transactions)", () => this.reconnect()),
      this.info);
    this.edHost = el("div", { class: "editor-host" });
    const split = el("div", { class: "splitter-h" });
    this.rtabs = el("div", { class: "rtabs" });
    this.rbody = el("div", { class: "rbody" });
    this.outputEl = el("div", { class: "output" });
    this.el = el("div", { class: "pane" }, toolbar, this.edHost, split, el("div", { class: "results" }, this.rtabs, this.rbody));
    this.ed = new Editor(this.edHost, {
      value: sql, keys: { run: () => this.run("current"), runAll: () => this.run("all"), format: () => this.format() },
      onChange: () => { if (this.file && !this.loading) this.setDirty(true); saveState(); },
    });
    dragSplitter(split, ev => {
      const top = this.edHost.getBoundingClientRect().top;
      const max = this.el.getBoundingClientRect().bottom - 80;
      this.edHost.style.height = Math.max(60, Math.min(ev.clientY - top, max - top)) + "px";
      this.ed.refresh();
    });
    this.results = [];
    this.renderResultTabs("output");
    this.fillConnSelect();
    this.paintTxn();
    this.paintConnState();
  }
  onShow() { setTimeout(() => { this.ed.refresh(); this.ed.focus(); }); }
  onConnectionsChanged() {
    if (this.cid && !connById(this.cid)) this.cid = null;
    this.fillConnSelect();
    if (this.header) Tabs.paintDot(this);
  }
  updateTitle() {
    if (!this.titleEl) return;
    this.titleEl.textContent = (this.running ? "⏳ " : "") + (this.dirty ? "* " : "") + this.title;
    Tabs.paintDot(this);
  }
  setDirty(on) {
    if (this.dirty === on) return;
    this.dirty = on;
    this.updateTitle();
  }
  rememberBinding() {
    if (!this.file) return;
    S.fileBindings[bindingKey(this.file.folder, this.file.path)] = { cid: this.ref, schema: this.schema };
    saveState();
  }
  setContent(text) {  // replace the text without marking the file as changed
    this.loading = true;
    try { this.ed.setValue(text); } finally { this.loading = false; }
  }
  fillConnSelect() {
    this.connSel.innerHTML = "";
    this.connSel.append(el("option", { value: "" }, "— choose —"));
    for (const c of S.conns) this.connSel.append(el("option", { value: c.id }, c.name));
    this.connSel.value = this.cid || "";
  }
  async setConnection(cid, schema, initial = false) {
    this.cid = cid;
    this.connSel.value = cid || "";
    this.paintConnState();
    this.schemaSel.innerHTML = "";
    if (this.header) Tabs.paintDot(this);
    if (!initial) { saveState(); this.rememberBinding(); }
    this.fillDbSelect([], null);
    if (!cid) { this.info.textContent = ""; return; }
    const ref = this.ref;
    this.ed.setMode(modeFor(dialectOf(ref)));
    if (initial && !S.meta[ref]) { this.showOffline(schema); return; }  // reopened at startup: connect when used
    this.offline = false;
    try {
      const m = await loadMeta(ref);
      if (ref !== this.ref) return;  // switched to another database meanwhile
      this.ed.setMode(modeFor(m.dialect));
      this.loadDatabases(m.dialect);
      for (const s of m.schemas) this.schemaSel.append(el("option", { value: s.name }, s.name + (s.default ? " (default)" : "")));
      this.setSchema(schema && m.schemas.some(s => s.name === schema) ? schema : m.default, initial);
      this.info.textContent = `${m.dialect} ${m.version}`;
      this.refreshTxn();  // the server may still hold this console's transaction (e.g. after switching workspace)
    } catch (e) {
      this.info.textContent = "not connected";
      this.log("error", `Could not connect: ${e.message}`);
    }
  }
  /* Shows the saved data source and schema without connecting. Running a query, opening the schema
     list, or expanding the data source in the explorer connects (goOnline). */
  showOffline(schema) {
    this.offline = true;
    this.fillDbSelect([], null);
    this.schema = schema || null;
    this.schemaSel.innerHTML = "";
    this.schemaSel.append(el("option", { value: schema || "" }, schema || "(default)"));
    this.schemaSel.value = schema || "";
    this.info.textContent = "";
    this.paintConnState();
  }
  goOnline() {
    if (!this.offline || !this.cid) return;
    this.offline = false;
    return this.setConnection(this.cid, this.schema, true);
  }
  fillDbSelect(names, current) {
    const show = !!this.cid && MULTI_DB.has(dialectOf(this.ref));
    this.dbLbl.hidden = this.dbSel.hidden = !show;
    this.dbSel.innerHTML = "";
    const value = this.database || current || "";
    for (const n of names.length ? names : [value]) {
      this.dbSel.append(el("option", { value: n }, (n || "(default)") + (current && n === current ? " (default)" : "")));
    }
    this.dbSel.value = value;
  }
  async loadDatabases(dialect) {
    if (!MULTI_DB.has(dialect)) return this.fillDbSelect([], null);
    try {
      const d = await wapi("GET", `/connections/${this.cid}/databases`);
      this.dbDefault = d.current;
      this.fillDbSelect(d.databases, d.current);
    } catch { this.fillDbSelect([], null); }
  }
  async changeDatabase(name) {
    const current = this.database || this.dbDefault || "";
    if (name === current) return;
    if (!(await this.resolvePending("switching database"))) { this.dbSel.value = current; return; }
    this.setTxn(null);
    this.database = name && name !== this.dbDefault ? name : null;
    saveState();
    this.setConnection(this.cid, null);
  }
  paintConnState() {
    if (!this.connDot) return;
    paintStatusDot(this.connDot, !!this.cid && ConnStatus.live.has(this.cid));
  }
  setSchema(schema, initial = false) {
    this.schema = schema || null;
    this.schemaSel.value = schema || "";
    if (this.header) Tabs.paintDot(this);
    if (!initial) { saveState(); this.rememberBinding(); }
    this.loadCompletion();
  }
  async loadCompletion(force = false) {
    if (!this.cid) return;
    try { this.ed.setTables((await loadCompletion(this.ref, this.schema, force)).tables); } catch { /* autocomplete is optional */ }
  }
  async rename() {
    if (this.file) { Files.renameEntry(this.file.folder, this.file.path); return; }
    const t = await promptDialog("Rename console", "Name", this.title);
    if (t) { this.title = t; this.updateTitle(); saveState(); }
  }
  async save({ overwrite = false } = {}) {
    if (!this.file) return this.saveAs();
    try {
      const r = await wapi("PUT", "/files/write", { folder: this.file.folder, path: this.file.path, content: this.ed.value(),
        mtime: this.fileMeta.mtime, overwrite, eol: this.fileMeta.eol, bom: this.fileMeta.bom });
      this.fileMeta.mtime = r.mtime;
      this.setDirty(false);
      saveState();
      setStatus(`Saved ${this.file.path}`);
      return true;
    } catch (e) {
      if (e.status !== 409) { toast(`Couldn't save: ${e.message}`, "error"); return false; }
      const choice = await choiceDialog("File changed on disk",
        `${e.message}\nOverwrite it with your version, or reload it from disk and lose your changes?`,
        [{ label: "Cancel", value: null }, { label: "Reload from disk", value: "reload" },
         { label: "Overwrite", value: "overwrite", class: "primary danger" }]);
      if (choice === "overwrite") return this.save({ overwrite: true });
      if (choice === "reload") await this.reloadFromDisk();
      return false;
    }
  }
  async reloadFromDisk() {
    try {
      const f = await wapi("GET", `/files/read?folder=${encodeURIComponent(this.file.folder)}&path=${encodeURIComponent(this.file.path)}`);
      this.setContent(f.content);
      this.fileMeta = { mtime: f.mtime, eol: f.eol, bom: f.bom };
      this.setDirty(false);
      saveState();
    } catch (e) { toast(e.message, "error"); }
  }
  async saveAs() {
    const usable = S.folders.filter(f => !f.missing);
    const folderSel = el("select", { style: "width:100%" }, usable.map(f => el("option", { value: f.id }, `${f.name} (${f.path})`)));
    folderSel.value = this.file && folderById(this.file.folder) ? this.file.folder : "builtin";
    const dir = this.file ? this.file.path.split("/").slice(0, -1).join("/") : "";
    const dirInp = el("input", { value: dir, placeholder: "(top level)", style: "width:100%" });
    const nameInp = el("input", { value: this.file ? baseName(this.file.path) : `${this.title.replace(/[^\w.-]+/g, "_")}.sql`, style: "width:100%" });
    const msg = el("span", { class: "testres error" });
    const doSave = async (close, overwrite = false) => {
      let name = nameInp.value.trim();
      if (!name) { msg.textContent = "Enter a file name."; return; }
      if (!/\.[^./]+$/.test(name)) name += ".sql";
      const sub = dirInp.value.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      const path = sub ? `${sub}/${name}` : name;
      const meta = this.file ? this.fileMeta : { eol: "\n", bom: false };
      const folder = folderSel.value;
      try {
        const r = await wapi("PUT", "/files/write", { folder, path, content: this.ed.value(), mtime: null, overwrite, eol: meta.eol, bom: meta.bom });
        close();
        const other = S.tabs.find(t => t !== this && t.file && t.file.folder === folder && t.file.path === r.path);
        if (other) { other.dirty = false; Tabs.close(other); }
        this.file = { folder, path: r.path };
        this.fileMeta = { mtime: r.mtime, eol: meta.eol, bom: meta.bom };
        this.title = r.name;
        this.dirty = false;
        this.updateTitle();
        this.rememberBinding();
        Files.reloadFolder(folder);
        setStatus(`Saved ${r.path}`);
      } catch (e) {
        if (e.status === 409 && !overwrite) {
          if (await confirmDialog("Replace file", `${e.message} Replace it?`, "Replace", true)) doSave(close, true);
        } else msg.textContent = e.message;
      }
    };
    const close = modal("Save as", el("div", { class: "form" },
      el("label", {}, "Folder"), folderSel, el("label", {}, "Subfolder"), dirInp, el("label", {}, "File name"), nameInp),
    [{ label: "Cancel", onClick: c => c() }, { label: "Save", class: "primary", onClick: c => doSave(c) }], { left: msg });
    nameInp.addEventListener("keydown", e => { if (e.key === "Enter") doSave(close); });
    setTimeout(() => { nameInp.focus(); nameInp.select(); });
  }
  async format() {
    const sel = this.ed.hasSelection();
    const src = sel ? this.ed.selection() : this.ed.value();
    try {
      const { sql } = await api("POST", "/api/format", { sql: src });
      sel ? this.ed.replaceSelection(sql) : this.ed.setValue(sql);
    } catch (e) { toast(e.message, "error"); }
  }
  setRunning(on) {
    this.running = on;
    this.btnRun.disabled = this.btnRunAll.disabled = this.modeSel.disabled = on;
    this.btnCancel.disabled = !on;
    this.paintTxn();
  }
  paintTxn() {
    const { open, pending } = this.txn;
    this.btnCommit.hidden = this.btnRollback.hidden = !this.manual;
    this.btnCommit.disabled = this.btnRollback.disabled = this.running || !open;
    this.btnCommit.textContent = pending ? `✓ Commit (${pending})` : "✓ Commit";
    this.btnCommit.classList.toggle("primary", pending > 0);
    this.btnCommit.title = pending ? `Commit: save ${pending} uncommitted change${pending > 1 ? "s" : ""} to the database`
      : "Commit: save this console's changes to the database";
    this.modeSel.classList.toggle("manual", this.manual);
    this.updateTitle();
  }
  setTxn(txn) {
    this.txn = txn || { open: false, pending: 0 };
    this.paintTxn();
  }
  async refreshTxn() {
    if (!this.cid) return this.setTxn(null);
    try { this.setTxn(await wapi("GET", `/connections/${this.ref}/txn?console_id=${enc(this.id)}`)); } catch { /* keep the last state */ }
  }
  async endTxn(commit) {
    if (!this.cid) return false;
    try {
      this.setTxn(await wapi("POST", `/connections/${this.ref}/${commit ? "commit" : "rollback"}`, { console_id: this.id }));
      this.log("ok", commit ? "Committed." : "Rolled back.");
      toast(commit ? "Committed" : "Rolled back", "ok");
      return true;
    } catch (e) {
      toast(e.message, "error");
      this.refreshTxn();
      return false;
    }
  }
  /* Asks to commit or roll back before something that would lose uncommitted changes. False if cancelled. */
  async resolvePending(what) {
    const n = this.txn.pending;
    if (!n) return true;
    Tabs.activate(this);
    const choice = await choiceDialog("Uncommitted changes",
      `${this.title} has ${n} uncommitted change${n > 1 ? "s" : ""}. Commit or roll back before ${what}?`,
      [{ label: "Cancel", value: null }, { label: "Roll back", value: "rollback" }, { label: "Commit", value: "commit", class: "primary" }]);
    return choice ? this.endTxn(choice === "commit") : false;
  }
  async setManual(on) {
    if (on === this.manual) return;
    if (!on && !(await this.resolvePending("switching to auto-commit"))) { this.modeSel.value = "manual"; return; }
    this.manual = on;
    this.setTxn(null);
    saveState();
    this.log("", on ? "Manual commit: changes stay in a transaction until you Commit or Roll back. The next run starts a new session."
                    : "Auto-commit: each statement is saved as soon as it runs. The next run starts a new session.");
  }
  async changeConnection(cid) {
    if (!(await this.resolvePending("switching data source"))) { this.connSel.value = this.cid || ""; return; }
    this.setTxn(null);
    this.database = null;
    this.setConnection(cid, null);
  }
  confirmUnsafe(stmts) {
    const n = stmts.length;
    const shown = stmts.slice(0, 3).map(s => s.length > 300 ? s.slice(0, 300) + "…" : s).join("\n\n");
    const after = this.manual ? "Manual commit is on, so you can still roll back afterwards."
      : "Auto-commit is on, so the change is saved straight away and can't be undone.";
    return confirmDialog(n > 1 ? "Change every row?" : "Change every row?",
      `${n > 1 ? `${n} statements have` : "This statement has"} no WHERE clause, so ${n > 1 ? "they" : "it"} will change every row in the table:\n\n` +
      `${shown}${n > 3 ? `\n\n…and ${n - 3} more` : ""}\n\n${after}`, "Run anyway", true);
  }
  async run(mode) {
    if (this.running || this.confirming) return;
    if (!this.cid) { toast("Choose a data source for this console first.", "error"); return; }
    const d = dialectOf(this.ref);
    let stmts, clear = () => {};
    if (this.ed.hasSelection()) {
      const base = this.ed.selectionStart();
      const parts = splitSql(this.ed.selection(), d);
      stmts = parts.map(s => s.text);
      if (parts.length) clear = this.ed.mark(base + parts[0].start, base + parts[parts.length - 1].end);
    } else {
      const all = splitSql(this.ed.value(), d);
      if (mode === "all") {
        stmts = all.map(s => s.text);
        if (all.length) clear = this.ed.mark(all[0].start, all[all.length - 1].end);
      } else {
        const s = statementAt(all, this.ed.cursorIndex());
        stmts = s ? [s.text] : [];
        if (s) clear = this.ed.mark(s.start, s.end);
      }
    }
    if (!stmts.length) { toast("There's nothing to run."); clear(); return; }
    const unsafe = stmts.filter(s => unsafeStatement(s, d));
    if (unsafe.length) {
      this.confirming = true;
      const ok = await this.confirmUnsafe(unsafe).finally(() => { this.confirming = false; });
      if (!ok) { clear(); return; }
    }
    this.setRunning(true);
    setStatus(`Running ${stmts.length} statement(s)…`);
    const t0 = performance.now();
    try {
      const { results, txn } = await wapi("POST", `/connections/${this.ref}/query`,
        { statements: stmts, console_id: this.id, schema: this.schema, max_rows: this.maxRows, manual: this.manual });
      this.setTxn(txn);
      this.showResults(results);
      if (this.offline) this.goOnline();  // connected now: load schemas and autocomplete
      setStatus(`${results.length} statement(s) run in ${Math.round(performance.now() - t0)} ms`);
      if (results.some(r => r.ok && /^\s*(create|alter|drop|rename|comment|truncate)\b/i.test(r.sql))) this.schemaChanged();
    } catch (e) {
      this.log("error", e.message);
      this.renderResultTabs("output");
      setStatus("");
      this.refreshTxn();
    } finally {
      this.setRunning(false);
      setTimeout(clear, 500);
    }
  }
  schemaChanged() {
    loadCompletion(this.ref, this.schema, true);
    this.loadCompletion();
    Tree.reloadKey(`s|${this.ref}|${this.schema}`);
  }
  async cancel() {
    try { await wapi("POST", `/connections/${this.ref}/cancel`, { console_id: this.id }); this.log("", "Cancel requested."); }
    catch (e) { toast(e.message, "error"); }
  }
  async reconnect() {
    if (!this.cid || !(await this.resolvePending("reconnecting"))) return;
    try {
      await wapi("POST", `/connections/${this.ref}/reconnect`, { console_id: this.id });
      this.setTxn(null);
      this.log("ok", "Session closed. The next run opens a new connection.");
    }
    catch (e) { toast(e.message, "error"); }
  }
  log(kind, msg, sql) {
    const line = el("div", {}, el("span", { class: "ts" }, `[${now()}] `),
      sql ? el("span", { class: "sqlline" }, sql.length > 300 ? sql.slice(0, 300) + "…" : sql) : null,
      sql ? el("br") : null, el("span", { class: kind }, msg));
    this.outputEl.append(line);
    this.outputEl.scrollTop = this.outputEl.scrollHeight;
  }
  showResults(results) {
    this.results = [];
    let n = 0, firstError = false;
    for (const r of results) {
      const oneLine = r.sql.replace(/\s+/g, " ");
      if (!r.ok) { this.log("error", r.error, oneLine); firstError = true; continue; }
      if (r.note) { this.log("ok", r.note, oneLine); continue; }
      if (r.columns) {
        n++;
        this.log("ok", `${r.rows.length} row(s) retrieved in ${r.ms} ms${r.truncated ? ` (limited to ${this.maxRows}; more rows exist)` : ""}`, oneLine);
        this.results.push({ ...r, title: `Result ${n}` });
      } else {
        this.log("ok", `${r.rowcount >= 0 ? r.rowcount + " row(s) affected" : "Completed"} in ${r.ms} ms${this.manual && r.rowcount !== 0 && !/^\s*(select|show|explain|with|values)\b/i.test(r.sql) ? " (not committed yet)" : ""}`, oneLine);
      }
    }
    this.renderResultTabs(firstError || !this.results.length ? "output" : this.results.length - 1);
  }
  renderResultTabs(active) {
    this.rtabs.innerHTML = "";
    const hasErr = this.outputEl.lastElementChild?.querySelector(".error");
    const mk = (label, key, cls = "") => el("div", { class: `rtab ${cls} ${key === active ? "active" : ""}`, onclick: () => this.renderResultTabs(key) }, label);
    this.rtabs.append(mk("Output", "output", hasErr && active === "output" ? "error" : ""));
    this.results.forEach((r, i) => this.rtabs.append(mk(`${r.title} (${r.rows.length}${r.truncated ? "+" : ""})`, i)));
    this.rbody.innerHTML = "";
    if (active === "output") { this.rbody.append(this.outputEl); this.outputEl.scrollTop = this.outputEl.scrollHeight; return; }
    const r = this.results[active];
    if (!r.grid) {
      r.grid = new Grid({
        columns: r.columns.map(name => ({ name })),
        rowCount: () => r.rows.length,
        getValue: (row, c) => r.rows[row][c],
      });
    }
    const name = `result_${active + 1}`;
    const bar = el("div", { class: "ptoolbar" },
      el("span", { class: "info", style: "margin-left:0" }, `${r.rows.length} row(s)${r.truncated ? " (truncated)" : ""} · ${r.columns.length} column(s) · ${r.ms} ms`),
      el("span", { style: "flex:1" }),
      el("button", { onclick: () => download(`${name}.csv`, toCSV(r.columns, r.grid.allRows()), "text/csv") }, "Export CSV"),
      el("button", { onclick: () => download(`${name}.json`, toJSON(r.columns, r.grid.allRows()), "application/json") }, "Export JSON"),
      el("button", { onclick: () => copyText(toTSV([r.columns, ...r.grid.allRows()])) }, "Copy all (TSV)"));
    this.rbody.append(bar, r.grid.wrap);
    r.grid.render();
  }
  async canClose() {
    if (this.running && !(await confirmDialog("Close console", "A query is still running. Close the console anyway?", "Close"))) return false;
    if (!(await this.resolvePending("closing it"))) return false;
    if (!this.dirty) return true;
    Tabs.activate(this);
    const choice = await choiceDialog("Unsaved changes", `Save the changes to ${this.title}?`,
      [{ label: "Cancel", value: null }, { label: "Don't save", value: "discard" }, { label: "Save", value: "save", class: "primary" }]);
    if (choice === "save") return this.save();
    return choice === "discard";
  }
  dispose() { if (this.cid) wapi("POST", `/connections/${this.ref}/reconnect`, { console_id: this.id }).catch(() => {}); }
}

function openConsole(opts = {}) {
  const t = new ConsoleTab(opts);
  Tabs.add(t);
  return t;
}

// ============================================================ table data tab
class DataTab {
  constructor(cid, schema, table, kind = "table") {
    Object.assign(this, { kind: "data", cid, schema, table, objKind: kind });
    this.title = table;
    this.limit = 200; this.offset = 0; this.sort = null;
    this.data = null;
    this.resetEdits();
    const b = (label, title, fn, cls = "") => el("button", { class: cls, title, onclick: fn }, label);
    this.btnSubmit = b("✓ Submit", "Write pending changes to the database", () => this.submit(), "primary");
    this.btnRevert = b("↺ Revert", "Discard pending changes", () => { this.resetEdits(); this.grid.render(); this.updateButtons(); });
    this.btnAdd = b("＋ Row", "Add a new row", () => this.addRow());
    this.btnDel = b("－ Row", "Delete the selected rows", () => this.deleteRows());
    this.whereInp = el("input", { class: "sql", placeholder: "WHERE …", style: "width:260px", onkeydown: e => { if (e.key === "Enter") this.reload(0); } });
    this.orderInp = el("input", { class: "sql", placeholder: "ORDER BY …", style: "width:160px", onkeydown: e => { if (e.key === "Enter") { this.sort = null; this.reload(0); } } });
    this.limitSel = el("select", { onchange: () => { this.limit = +this.limitSel.value; this.reload(0); } },
      [50, 100, 200, 500, 1000, 5000].map(n => el("option", { value: n, selected: n === this.limit }, n)));
    this.pageInfo = el("span", { class: "info", style: "margin-left:0" });
    this.btnFirst = b("|◀", "First page", () => this.reload(0));
    this.btnPrev = b("◀", "Previous page", () => this.reload(Math.max(0, this.offset - this.limit)));
    this.btnNext = b("▶", "Next page", () => this.reload(this.offset + this.limit));
    this.btnLast = b("▶|", "Last page", () => this.reload(Math.max(0, Math.floor((this.data.total - 1) / this.limit) * this.limit)));
    const bar = el("div", { class: "ptoolbar" },
      b("⟳", "Reload", () => this.reload()), this.btnAdd, this.btnDel, this.btnSubmit, this.btnRevert, el("span", { class: "sep" }),
      this.whereInp, this.orderInp, el("span", { class: "sep" }),
      this.btnFirst, this.btnPrev, this.pageInfo, this.btnNext, this.btnLast, this.limitSel, el("span", { class: "sep" }),
      b("DDL", "Show the table definition", () => openDdl(cid, schema, table, kind)),
      b("Console", "Open a console that queries this table", () => openConsole({ cid, schema, sql: selectSql(cid, schema, table) })));
    this.grid = new Grid({
      columns: [],
      rowCount: () => (this.data ? this.data.rows.length : 0) + this.newRows.length,
      getValue: (r, c) => this.valueAt(r, c),
      rowClass: r => r >= this.base() ? "new" : this.deleted.has(r) ? "del" : "",
      cellClass: (r, c) => this.edits.get(r)?.has(c) ? "mod" : "",
      canEdit: (r, c) => this.canEdit(r, c),
      commitEdit: (r, c, v) => this.setValue(r, c, v),
      onSort: c => this.toggleSort(c),
      sortState: () => this.sort,
      rowNumberOffset: () => this.offset,
      contextItems: (g, r, c) => [
        { label: "Edit cell", key: "F2", disabled: c == null || !this.canEdit(r, c), action: () => g.edit(r, c) },
        { label: "Set NULL", disabled: c == null || !this.canEdit(r, c), action: () => { this.setValue(r, c, null); g.render(); } },
        { label: "Revert row", disabled: !this.edits.has(r) && !this.deleted.has(r), action: () => { this.edits.delete(r); this.deleted.delete(r); g.render(); this.updateButtons(); } },
        "-",
        { label: "Add row", disabled: !this.editableTable(), action: () => this.addRow() },
        { label: "Delete row(s)", disabled: !this.editableTable() || !this.data.pk.length, action: () => this.deleteRows() },
      ],
    });
    this.el = el("div", { class: "pane" }, bar, this.grid.wrap);
    this.reload(0);
  }
  base() { return this.data ? this.data.rows.length : 0; }
  resetEdits() { this.edits = new Map(); this.newRows = []; this.deleted = new Set(); }
  pending() { let n = this.newRows.length + this.deleted.size; this.edits.forEach((m, r) => { if (!this.deleted.has(r)) n += m.size ? 1 : 0; }); return n; }
  editableTable() { return this.objKind === "table" && this.data; }
  canEdit(r, c) {
    if (!this.editableTable() || !this.data.columns[c].editable) return false;
    if (r >= this.base()) return true;
    return this.data.pk.length > 0 && !this.deleted.has(r);
  }
  valueAt(r, c) {
    const b = this.base();
    if (r >= b) return this.newRows[r - b][c];
    const m = this.edits.get(r);
    return m && m.has(c) ? m.get(c) : this.data.rows[r][c];
  }
  setValue(r, c, v) {
    const b = this.base();
    if (r >= b) { this.newRows[r - b][c] = v; }
    else {
      let m = this.edits.get(r);
      if (!m) this.edits.set(r, m = new Map());
      if (v === this.data.rows[r][c] || (v !== null && String(v) === String(this.data.rows[r][c]))) m.delete(c);
      else m.set(c, v);
      if (!m.size) this.edits.delete(r);
    }
    this.updateButtons();
  }
  addRow() {
    if (!this.editableTable()) return;
    this.newRows.push(new Array(this.data.columns.length).fill(undefined));
    this.grid.view = null; this.grid.render();
    const r = this.base() + this.newRows.length - 1;
    const cols = this.data.columns;
    let firstEditable = cols.findIndex(c => c.editable && !c.pk);  // keys are usually generated
    if (firstEditable < 0) firstEditable = cols.findIndex(c => c.editable);
    this.grid.wrap.scrollTop = this.grid.wrap.scrollHeight;
    if (firstEditable >= 0) this.grid.edit(r, firstEditable);
    this.updateButtons();
  }
  deleteRows() {
    if (!this.editableTable()) return;
    const rows = this.grid.selectedRows();
    if (!rows.length) { toast("Select rows first: click the row numbers."); return; }
    const b = this.base();
    if (!this.data.pk.length && rows.some(r => r < b)) { toast("This table has no primary key, so its rows can't be deleted here.", "error"); return; }
    rows.filter(r => r >= b).sort((x, y) => y - x).forEach(r => this.newRows.splice(r - b, 1));
    rows.filter(r => r < b).forEach(r => this.deleted.has(r) ? this.deleted.delete(r) : this.deleted.add(r));
    this.grid.reset(); this.grid.render(); this.updateButtons();
  }
  toggleSort(c) {
    if (!this.sort || this.sort.c !== c) this.sort = { c, desc: false };
    else if (!this.sort.desc) this.sort.desc = true;
    else this.sort = null;
    this.orderInp.value = "";
    this.reload(0);
  }
  updateButtons() {
    const n = this.pending();
    this.btnSubmit.textContent = n ? `✓ Submit (${n})` : "✓ Submit";
    this.btnSubmit.disabled = this.btnRevert.disabled = !n;
    const ed = !!this.editableTable();
    this.btnAdd.disabled = !ed;
    this.btnDel.disabled = !ed || !this.data.pk.length;
    if (this.titleEl) this.titleEl.textContent = (n ? "* " : "") + this.title;
    if (this.data) {
      const { total, rows } = this.data;
      this.pageInfo.textContent = rows.length ? `${this.offset + 1}–${this.offset + rows.length} of ${total.toLocaleString()} · ${this.data.ms} ms` : `0 of ${total}`;
      this.btnFirst.disabled = this.btnPrev.disabled = this.offset === 0;
      this.btnNext.disabled = this.btnLast.disabled = this.offset + this.limit >= total;
    }
  }
  async reload(offset = this.offset) {
    if (this.pending() && !(await confirmDialog("Discard changes", "You have changes that haven't been submitted. Discard them?", "Discard", true))) return;
    const sort = this.sort && this.data ? { column: this.data.columns[this.sort.c].name, desc: this.sort.desc } : null;
    try {
      setStatus(`Loading ${this.table}…`);
      const data = await wapi("POST", `/connections/${this.cid}/data`, {
        schema: this.schema, table: this.table, where: this.whereInp.value, order_by: this.orderInp.value,
        sort, limit: this.limit, offset,
      });
      this.data = data; this.offset = offset;
      this.resetEdits();
      this.grid.o.columns = data.columns;
      this.grid.reset(); this.grid.render();
      this.updateButtons();
      setStatus("");
      if (this.objKind === "table" && !data.pk.length) setStatus(`${this.table} has no primary key, so it is read-only except for new rows.`);
    } catch (e) {
      toast(e.message, "error"); setStatus("");
      if (!this.data) this.grid.wrap.innerHTML = `<div class="grid-empty">${esc(e.message)}</div>`;
    }
  }
  async submit() {
    const cols = this.data.columns, pkIdx = this.data.pk.map(n => cols.findIndex(c => c.name === n));
    const pkOf = r => Object.fromEntries(pkIdx.map(i => [cols[i].name, this.data.rows[r][i]]));
    const updates = [], deletes = [], inserts = [];
    this.edits.forEach((m, r) => {
      if (this.deleted.has(r) || !m.size) return;
      updates.push({ pk: pkOf(r), values: Object.fromEntries([...m].map(([c, v]) => [cols[c].name, v])) });
    });
    this.deleted.forEach(r => deletes.push({ pk: pkOf(r) }));
    for (const row of this.newRows) {
      const values = {};
      row.forEach((v, c) => { if (v !== undefined) values[cols[c].name] = v; });
      inserts.push({ values });
    }
    try {
      const res = await wapi("POST", `/connections/${this.cid}/apply`, { schema: this.schema, table: this.table, updates, inserts, deletes });
      toast(`Saved: ${res.updated} updated, ${res.inserted} inserted, ${res.deleted} deleted`, "ok");
      this.resetEdits();
      await this.reload();
    } catch (e) { toast(`Changes not saved (rolled back):\n${e.message}`, "error"); }
  }
  async canClose() {
    return !this.pending() || confirmDialog("Close", `${this.table} has changes that haven't been submitted. Close it and discard them?`, "Discard", true);
  }
}

function openData(cid, schema, table, kind = "table") {
  const existing = S.tabs.find(t => t.kind === "data" && t.cid === cid && t.schema === schema && t.table === table);
  if (existing) return Tabs.activate(existing);
  Tabs.add(new DataTab(cid, schema, table, kind));
}

// ============================================================ DDL / structure tab
async function openDdl(cid, schema, name, kind = "table") {
  const existing = S.tabs.find(t => t.kind === "ddl" && t.cid === cid && t.schema === schema && t.table === name);
  if (existing) return Tabs.activate(existing);
  let info;
  try { info = await wapi("GET", `/connections/${cid}/table?schema=${encodeURIComponent(schema || "")}&name=${encodeURIComponent(name)}&kind=${kind}`); }
  catch (e) { toast(e.message, "error"); return; }
  const host = el("div", { class: "editor-host", style: "flex:1;height:auto" });
  const colRows = info.columns.map(c => el("tr", {},
    el("td", {}, (info.pk.includes(c.name) ? "🔑 " : "") + c.name), el("td", {}, c.type),
    el("td", {}, c.nullable ? "" : "NOT NULL"), el("td", {}, c.default ?? ""), el("td", {}, c.comment ?? "")));
  const infoEl = el("div", { class: "ddl-info" },
    el("table", {}, el("tr", {}, ["Column", "Type", "Null", "Default", "Comment"].map(h => el("th", {}, h))), colRows),
    info.foreign_keys.length ? el("div", { style: "margin-top:8px;color:var(--muted)" },
      info.foreign_keys.map(f => el("div", {}, `FK ${f.name || ""}: (${f.columns.join(", ")}) → ${f.ref_schema ? f.ref_schema + "." : ""}${f.ref_table}(${f.ref_columns.join(", ")})`))) : null);
  const tab = {
    kind: "ddl", cid, schema, table: name, title: `${name} (DDL)`,
    el: el("div", { class: "pane" },
      el("div", { class: "ptoolbar" },
        el("button", { onclick: () => copyText(info.ddl) }, "Copy DDL"),
        el("button", { onclick: () => openConsole({ cid, schema, sql: info.ddl }) }, "Open in console"),
        kind !== "sequence" ? el("button", { onclick: () => openData(cid, schema, name, kind) }, "View data") : null),
      infoEl, host),
    onShow() { setTimeout(() => tab.ed.refresh()); },
  };
  Tabs.add(tab);
  tab.ed = new Editor(host, { value: info.ddl, mode: modeFor(dialectOf(cid)), readOnly: true });
}

// ============================================================ explorer tree
class TreeNode {
  constructor(spec, depth = 0, tree = Tree, parent = null) {
    Object.assign(this, spec);
    this.tree = tree; this.parent = parent;
    this.depth = depth; this.children = []; this.expanded = false; this.loaded = false;
    this.twisty = el("span", { class: "twisty" }, spec.leaf ? "" : "▶");
    if (spec.connId) paintStatusDot(this.stat = el("span", { class: "cstat" }), ConnStatus.live.has(spec.connId));
    this.row = el("div", { class: "row", style: `padding-left:${6 + depth * 14}px`, title: spec.title || "" },
      this.twisty, el("span", { class: "ico", style: spec.iconColor ? `color:${spec.iconColor}` : "" }, spec.icon || ""),
      this.stat || null, el("span", { class: "label" }, spec.label), spec.hint ? el("span", { class: "hint" }, spec.hint) : null);
    this.ul = el("ul", { hidden: true });
    this.li = el("li", { class: spec.cls || "" }, this.row, this.ul);
    this.twisty.addEventListener("mousedown", e => { e.stopPropagation(); this.toggle(); });
    this.row.addEventListener("mousedown", () => this.tree.select(this));
    this.row.addEventListener("dblclick", () => this.open ? this.open() : this.toggle());
    this.row.addEventListener("contextmenu", e => {
      e.preventDefault(); this.tree.select(this);
      if (this.menu) showMenu(e.clientX, e.clientY, this.menu(this));
    });
    if (spec.key) tree.registry.set(spec.key, this);
  }
  async toggle() { if (this.leaf) return; this.expanded ? this.collapse() : await this.expand(); }
  collapse() {
    this.expanded = false; this.ul.hidden = true; this.twisty.textContent = "▶";
    if (this.key) this.tree.openKeys.delete(this.key);
  }
  async expand() {
    if (this.leaf) return;
    this.expanded = true; this.ul.hidden = false; this.twisty.textContent = "▼";
    if (this.key) this.tree.openKeys.add(this.key);
    if (!this.loaded) await this.reload();
  }
  async reload() {
    if (this.leaf) return;
    const wasOpen = new Set(this.children.filter(c => c.expanded).map(c => c.key || c.label));
    this.ul.innerHTML = "";
    this.ul.append(el("li", { class: "row loading", style: `padding-left:${20 + (this.depth + 1) * 14}px` }, "Loading…"));
    try {
      const specs = await this.load();
      this.ul.innerHTML = "";
      this.children = specs.map(s => new TreeNode(s, this.depth + 1, this.tree, this));
      for (const ch of this.children) this.ul.append(ch.li);
      this.loaded = true;
      for (const ch of this.children) {
        if ((wasOpen.has(ch.key || ch.label) || ch.autoExpand || (ch.key && this.tree.openKeys.has(ch.key))) && mayReopen(ch)) ch.expand();
      }
      if (!specs.length) this.ul.append(el("li", { class: "row loading", style: `padding-left:${20 + (this.depth + 1) * 14}px` }, "(empty)"));
    } catch (e) {
      this.ul.innerHTML = "";
      this.ul.append(el("li", { class: "row err", style: `padding-left:${20 + (this.depth + 1) * 14}px` }, e.message));
      this.loaded = false;
    }
  }
  filter(q) {
    let childMatch = false;
    for (const ch of this.children) if (ch.filter(q)) childMatch = true;
    const match = !q || this.label.toLowerCase().includes(q);
    this.li.hidden = !(match || childMatch);
    this.ul.hidden = q ? !(childMatch || (this.expanded && match)) : !this.expanded;
    return match || childMatch;
  }
}

// Re-drawing the tree reopens nodes that were open, but never connects: a data source is
// only reopened while it's still connected.
const mayReopen = n => !n.connId || ConnStatus.live.has(n.connId);
function makeTree(rootSel, rootSpecs, emptyText) {
  return {
    registry: new Map(),
    openKeys: new Set(),
    roots: [],
    selected: null,
    select(n) {
      this.selected?.row.classList.remove("selected");
      this.selected = n; n.row.classList.add("selected");
    },
    render() {
      const ul = $(rootSel);
      ul.innerHTML = "";
      this.selected = null;
      this.roots = rootSpecs().map(spec => new TreeNode(spec, 0, this));
      for (const r of this.roots) { ul.append(r.li); if ((this.openKeys.has(r.key) || r.autoExpand) && mayReopen(r)) r.expand(); }
      if (!this.roots.length) ul.append(el("li", { class: "row loading" }, emptyText));
    },
    reloadKey(key) { const n = this.registry.get(key); if (n && n.loaded && n.li.isConnected) n.reload(); },
  };
}
const Tree = makeTree("#tree", () => connTreeSpecs(), "No data sources yet: click ＋ Data Source, or import from DBeaver.");

const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
// Data sources grouped by their folder path ("Clients/Acme"), folders first.
function connTreeSpecs() {
  const root = { dirs: new Map(), conns: [] };
  for (const c of S.conns) {
    let n = root;
    for (const part of (c.folder || "").split("/").filter(Boolean)) {
      if (!n.dirs.has(part)) n.dirs.set(part, { dirs: new Map(), conns: [] });
      n = n.dirs.get(part);
    }
    n.conns.push(c);
  }
  const count = n => n.conns.length + [...n.dirs.values()].reduce((a, d) => a + count(d), 0);
  const specs = (n, prefix) => [
    ...[...n.dirs.entries()].sort((a, b) => byName(a[0], b[0])).map(([name, d]) => {
      const path = prefix ? `${prefix}/${name}` : name;
      return {
        key: `d|${path}`, label: name, icon: "📁", hint: String(count(d)), isFolder: true,
        load: async () => specs(d, path),
        menu: () => [
          { label: "New data source here…", action: () => connectionDialog(null, path) },
          { label: "Import from DBeaver…", action: () => dbeaverImportDialog() },
        ],
      };
    }),
    ...n.conns.slice().sort((a, b) => byName(a.name, b.name)).map(connSpec),
  ];
  return specs(root, "");
}
// The filter only searches loaded nodes, so load every folder (cheap: no database calls) before filtering.
async function loadAllFolders(nodes) {
  for (const n of nodes) {
    if (!n.isFolder) continue;
    if (!n.loaded) await n.reload();
    await loadAllFolders(n.children);
  }
}

const folder = (label, icon, items, extra = {}) => ({ label, icon, hint: String(items.length), load: async () => items, ...extra });

function connSpec(c) {
  return {
    key: `c|${c.id}`, connId: c.id, label: c.name, icon: TYPE_ICON[c.type] || "🔌", iconColor: c.color || null,
    hint: (c.type === "sqlite" ? "SQLite" : c.type === "custom" ? "" : `${c.host || "localhost"}${c.port ? ":" + c.port : ""}`)
      + (c.ssh && c.ssh.enabled && c.type !== "sqlite" ? `  ⇄ ssh${c.ssh.jumps && c.ssh.jumps.length ? ` +${c.ssh.jumps.length} jump` : ""}` : ""),
    title: S.drivers[c.type]?.label || c.type,
    load: async () => {
      const m = await loadMeta(c.id, true);
      if (!MULTI_DB.has(m.dialect)) return schemaSpecs(c.id, m);
      let d;
      try { d = await wapi("GET", `/connections/${c.id}/databases`); } catch { return schemaSpecs(c.id, m); }
      return d.databases.map(name => databaseSpec(c.id, name, name === d.current));
    },
    menu: n => [
      { label: "New console", action: () => openConsole({ cid: c.id }) },
      { label: ConnStatus.live.has(c.id) ? "Refresh" : "Connect", action: () => n.expand().then(() => n.reload()) },
      "-",
      { label: "Edit data source…", action: () => connectionDialog(c) },
      { label: "Duplicate", action: () => duplicateConnection(c) },
      { label: "Copy to workspace…", disabled: S.workspaces.length < 2, action: () => copyConnectionDialog(c) },
      { label: "Disconnect", action: async () => { await wapi("POST", `/connections/${c.id}/disconnect`); delete S.meta[c.id]; n.collapse(); n.loaded = false; toast(`Disconnected from ${c.name}`); } },
      "-",
      { label: "Delete…", action: () => deleteConnection(c) },
    ],
  };
}

function schemaSpecs(ref, m) {
  const user = m.schemas.filter(s => !s.system), sys = m.schemas.filter(s => s.system);
  const specs = user.map(s => schemaSpec(ref, s, m.schemas.length === 1));
  if (sys.length) specs.push(folder("system schemas", "⚙", sys.map(s => schemaSpec(ref, s)), { cls: "dim" }));
  return specs;
}
// One database on a data source's server. Its own database (isDefault) uses the data source's
// connection; any other opens a connection to that database when expanded.
function databaseSpec(cid, name, isDefault) {
  const ref = isDefault ? cid : dbRef(cid, name);
  return {
    key: `db|${ref}`, label: name, icon: "🛢", hint: isDefault ? "default" : "", autoExpand: isDefault,
    title: isDefault ? "The data source's own database" : "Another database on the same server",
    load: async () => schemaSpecs(ref, await loadMeta(ref, !isDefault)),
    menu: n => [
      { label: "New console", action: () => openConsole({ cid: ref }) },
      { label: "Refresh", action: () => n.expand().then(() => n.reload()) },
      ...(isDefault ? [] : [{ label: "Disconnect", action: async () => {
        await wapi("POST", `/connections/${ref}/disconnect`); delete S.meta[ref]; n.collapse(); n.loaded = false;
      } }]),
    ],
  };
}
function schemaSpec(cid, s, autoExpand = false) {
  return {
    key: `s|${cid}|${s.name}`, label: s.name, icon: "◫", hint: s.default ? "default" : "", cls: s.system ? "dim" : "", autoExpand,
    load: async () => {
      const o = await wapi("GET", `/connections/${cid}/objects?schema=${encodeURIComponent(s.name)}`);
      const out = [folder("tables", "▤", o.tables.map(t => tableSpec(cid, s.name, t, "table")))];
      if (o.views.length) out.push(folder("views", "▤", o.views.map(t => tableSpec(cid, s.name, t, "view"))));
      if (o.materialized_views.length) out.push(folder("materialized views", "▤", o.materialized_views.map(t => tableSpec(cid, s.name, t, "materialized_view"))));
      if (o.sequences.length) out.push(folder("sequences", "▤", o.sequences.map(q => ({ label: q, icon: "#", leaf: true }))));
      return out;
    },
    menu: n => [
      { label: "New console", action: () => openConsole({ cid, schema: s.name }) },
      { label: "Refresh", action: () => n.expand().then(() => n.reload()) },
      { label: "Copy name", action: () => copyText(s.name) },
    ],
  };
}

function tableSpec(cid, schema, name, kind) {
  const isView = kind !== "table";
  return {
    key: `t|${cid}|${schema}|${name}`, label: name, icon: isView ? "◩" : "▦", iconColor: isView ? "#9876aa" : "#6897bb",
    load: async () => {
      const info = await wapi("GET", `/connections/${cid}/table?schema=${encodeURIComponent(schema)}&name=${encodeURIComponent(name)}&kind=${kind}`);
      const out = info.columns.map(c => ({
        label: c.name, icon: info.pk.includes(c.name) ? "🔑" : "▪", leaf: true,
        hint: `${String(c.type).toLowerCase()}${c.nullable ? "" : " not null"}${c.default != null ? " = " + c.default : ""}`,
        title: c.comment || "",
      }));
      if (info.pk.length) out.push(folder("keys", "🗝", [{ label: `PRIMARY KEY (${info.pk.join(", ")})`, icon: "🔑", leaf: true }]));
      if (info.foreign_keys.length) out.push(folder("foreign keys", "🔗", info.foreign_keys.map(f => ({
        label: f.name || f.columns.join(", "), icon: "↗", leaf: true,
        hint: `(${f.columns.join(", ")}) → ${f.ref_table}(${f.ref_columns.join(", ")})`,
        open: () => openData(cid, f.ref_schema || schema, f.ref_table),
      }))));
      if (info.indexes.length) out.push(folder("indexes", "⚡", info.indexes.map(i => ({
        label: i.name || "(unnamed)", icon: i.unique ? "U" : "i", leaf: true, hint: `(${i.columns.join(", ")})${i.unique ? " unique" : ""}`,
      }))));
      return out;
    },
    open: () => openData(cid, schema, name, kind),
    menu: () => [
      { label: "Open data", key: "F4 / double-click", action: () => openData(cid, schema, name, kind) },
      { label: "Query in new console", action: () => { const t = openConsole({ cid, schema, sql: selectSql(cid, schema, name) }); setTimeout(() => t.run("all"), 50); } },
      { label: "Show DDL", action: () => openDdl(cid, schema, name, kind) },
      "-",
      { label: "Copy name", action: () => copyText(name) },
      { label: "Copy qualified name", action: () => copyText(qualifiedName(cid, schema, name)) },
      { label: "Insert SELECT into console", action: () => insertIntoConsole(cid, schema, selectSql(cid, schema, name)) },
    ],
  };
}

function insertIntoConsole(cid, schema, sql) {
  const a = S.active;
  if (a && a.kind === "console" && a.cid === cid) { a.ed.appendText(sql); a.ed.focus(); }
  else openConsole({ cid, schema, sql });
}

// ============================================================ data source dialog
// ---- SSH tunnel editor (DBeaver-style SSH host + jump hosts)
const AUTH_LABELS = { agent: "SSH agent", key: "Private key file", password: "Password" };

/* One SSH host. `hop` is the browser's view (secrets replaced by has_* flags). */
function hopEditor(hop, { title, onRemove, onUp, onDown, onInput }) {
  hop = hop || {};
  const known = !!hop.id;  // saved before: blank secret fields mean "keep the stored secret"
  let pwTouched = false, ppTouched = false;
  const inp = (v, ph, extra = {}) => el("input", { value: v || "", placeholder: ph, oninput: onInput, ...extra });
  const f = {
    host: inp(hop.host, "host name, IP, or ~/.ssh/config alias"),
    port: inp(hop.port, "22 / from ssh config", { style: "width:150px" }),
    user: inp(hop.user, "from ~/.ssh/config"),
    auth: el("select", {}, Object.entries(AUTH_LABELS).map(([k, l]) => el("option", { value: k }, l))),
    key_path: inp(hop.key_path, "C:\\Users\\me\\.ssh\\id_ed25519"),
    password: el("input", { type: "password", autocomplete: "new-password",
      placeholder: known && hop.has_password ? "•••••• (unchanged)" : "", oninput: () => { pwTouched = true; } }),
    passphrase: el("input", { type: "password", autocomplete: "new-password",
      placeholder: known && hop.has_passphrase ? "•••••• (unchanged)" : "(none, or key is in the agent)", oninput: () => { ppTouched = true; } }),
  };
  f.auth.value = hop.auth || "agent";
  const row = (label, input, hint) => {
    const parts = [el("label", {}, label), input];
    if (hint) parts.push(el("div", { class: "hint" }, hint));
    input._row = parts;
    return parts;
  };
  const head = el("div", { class: "hop-head" }, el("b", {}, title), el("span", { style: "flex:1" }),
    onUp ? el("button", { class: "icon", title: "Move up (closer to you)", onclick: onUp }, "▲") : null,
    onDown ? el("button", { class: "icon", title: "Move down (closer to the database)", onclick: onDown }, "▼") : null,
    onRemove ? el("button", { class: "icon danger", title: "Remove this jump host", onclick: onRemove }, "✕") : null);
  const form = el("div", { class: "form" },
    row("Host", f.host), row("Port", f.port), row("User", f.user), row("Authentication", f.auth),
    row("Key file", f.key_path, "Leave blank to use IdentityFile from ~/.ssh/config"), row("Passphrase", f.passphrase),
    row("Password", f.password));
  const show = () => {
    const a = f.auth.value;
    f.key_path._row.forEach(x => { x.style.display = a === "key" ? "" : "none"; });
    f.passphrase._row.forEach(x => { x.style.display = a === "key" ? "" : "none"; });
    f.password._row.forEach(x => { x.style.display = a === "password" ? "" : "none"; });
  };
  f.auth.addEventListener("change", () => { show(); onInput && onInput(); });
  show();
  return {
    el: el("div", { class: "hop" }, head, form),
    label: () => f.host.value.trim() || "?",
    collect: () => ({
      id: hop.id || uid(), host: f.host.value.trim(), port: f.port.value.trim(), user: f.user.value.trim(),
      auth: f.auth.value, key_path: f.key_path.value.trim(),
      password: known && !pwTouched ? null : f.password.value,
      passphrase: known && !ppTouched ? null : f.passphrase.value,
    }),
  };
}

function sshEditor(cfg, dbTarget) {
  cfg = cfg || {};
  const enabled = el("input", { type: "checkbox", checked: !!cfg.enabled });
  const impl = el("select", {}, [["auto", "Automatic"], ["openssh", "OpenSSH client (ssh.exe)"], ["builtin", "Built-in (paramiko)"]]
    .map(([v, l]) => el("option", { value: v }, l)));
  impl.value = cfg.implementation || "auto";
  const trust = el("input", { type: "checkbox", checked: !!cfg.trust_unknown });
  const remoteHost = el("input", { value: cfg.remote_host || "", placeholder: "same as Host on the General tab", oninput: () => preview() });
  const localPort = el("input", { value: cfg.local_port || "", placeholder: "automatic", style: "width:150px" });
  const route = el("div", { class: "route" });
  const jumpsBox = el("div");
  let jumps = [];
  const server = hopEditor(cfg.server, { title: "SSH server (connects to the database)", onInput: () => preview() });

  const preview = () => {
    const t = dbTarget();
    const hops = [...jumps.map(j => j.label()), server.label()];
    route.textContent = `Route: You → ${hops.join(" → ")} → ${remoteHost.value.trim() || t.host || "localhost"}${t.port ? ":" + t.port : ""}`;
  };
  const renderJumps = () => {
    jumpsBox.innerHTML = "";
    jumps.forEach(j => jumpsBox.append(j.el));
    preview();
  };
  const addJump = (hop) => {
    const ed = hopEditor(hop, {
      title: "Jump host",
      onInput: () => preview(),
      onRemove: () => { jumps = jumps.filter(x => x !== ed); retitle(); renderJumps(); },
      onUp: () => { const i = jumps.indexOf(ed); if (i > 0) { [jumps[i - 1], jumps[i]] = [jumps[i], jumps[i - 1]]; retitle(); renderJumps(); } },
      onDown: () => { const i = jumps.indexOf(ed); if (i < jumps.length - 1) { [jumps[i + 1], jumps[i]] = [jumps[i], jumps[i + 1]]; retitle(); renderJumps(); } },
    });
    jumps.push(ed);
    retitle();
  };
  const retitle = () => jumps.forEach((j, i) => { j.el.querySelector(".hop-head b").textContent = `Jump host ${i + 1}${i === 0 ? " (connected first)" : ""}`; });
  (cfg.jumps || []).forEach(h => addJump(h));

  const body = el("div", { class: "ssh-tab" },
    el("label", { class: "check" }, enabled, " Connect through an SSH tunnel"),
    el("div", { class: "hint", style: "margin:4px 0 10px" },
      "Hosts can be aliases from ~/.ssh/config. Blank users, ports and keys come from that config, like the ssh command."),
    route,
    el("div", { class: "ssh-body" },
      server.el,
      jumpsBox,
      el("button", { onclick: () => { addJump({}); renderJumps(); jumps[jumps.length - 1].el.querySelector("input").focus(); } }, "＋ Add jump host"),
      el("details", { class: "ssh-adv" }, el("summary", {}, "Advanced"),
        el("div", { class: "form" },
          el("label", {}, "Implementation"), impl,
          el("div", { class: "hint" }, "Automatic uses your ssh client (agent, host certificates, ~/.ssh/config), or the built-in one for saved passwords and key passphrases."),
          el("label", {}, "Database host"), remoteHost,
          el("div", { class: "hint" }, "The database's address as seen from the SSH server, for example localhost."),
          el("label", {}, "Local port"), localPort,
          el("label", {}, ""), el("label", { class: "check", style: "text-align:left" }, trust, " Skip host key verification (trust unknown hosts)")))));
  const sync = () => { body.querySelector(".ssh-body").style.display = enabled.checked ? "" : "none"; route.style.display = enabled.checked ? "" : "none"; };
  enabled.addEventListener("change", sync);
  sync();
  renderJumps();
  return {
    el: body,
    preview,
    collect: () => ({
      enabled: enabled.checked, implementation: impl.value, trust_unknown: trust.checked,
      remote_host: remoteHost.value.trim(), local_port: localPort.value.trim(),
      server: server.collect(), jumps: jumps.map(j => j.collect()),
    }),
  };
}

function connectionDialog(existing = null, folderPath = "") {
  const c = existing || { type: "postgresql", color: "", folder: folderPath };
  const f = {};
  const field = (key, label, input, hint) => {
    f[key] = input;
    const lab = el("label", {}, label);
    const parts = [lab, input];
    if (hint) parts.push(el("div", { class: "hint" }, hint));
    input._row = parts;
    return parts;
  };
  const typeSel = el("select", {}, Object.entries(S.drivers).map(([k, d]) => el("option", { value: k }, d.label)));
  typeSel.value = c.type;
  let pwTouched = false;
  const pw = el("input", { type: "password", autocomplete: "new-password", placeholder: existing && existing.has_password ? "•••••• (unchanged)" : "", oninput: () => { pwTouched = true; } });
  const form = el("div", { class: "form" },
    field("name", "Name", el("input", { value: c.name || "", placeholder: "My database" })),
    field("type", "Type", typeSel),
    field("host", "Host", el("input", { value: c.host || "", placeholder: "localhost", oninput: () => ssh.preview() })),
    field("port", "Port", el("input", { value: c.port || "", style: "width:100px", oninput: () => ssh.preview() })),
    field("database", "Database", el("input", { value: c.database || "" }), ""),
    field("username", "User", el("input", { value: c.username || "", autocomplete: "off" })),
    field("password", "Password", pw, "Saved in plain text in ~/.jetspark/workspaces/<workspace>/connections.json"),
    field("options", "URL options", el("input", { value: c.options || "", placeholder: "sslmode=require&connect_timeout=5" }), "Extra driver options as a query string"),
    field("url", "SQLAlchemy URL", el("input", { value: c.url || "", placeholder: "oracle+oracledb://user:pass@host:1521/?service_name=XE" }), "Any database SQLAlchemy supports, as long as its driver is installed"),
    field("folder", "Folder", el("input", { value: c.folder || "", placeholder: "(none), e.g. Clients/Acme", list: "connFolderList" }),
      "Groups data sources in the explorer. Use / for subfolders."),
    field("color", "Color", el("input", { type: "color", value: c.color || "#3574f0", style: "width:60px;padding:0" })),
    el("datalist", { id: "connFolderList" }, [...new Set(S.conns.map(x => x.folder).filter(Boolean))].sort(byName).map(x => el("option", { value: x }))));
  const dbTarget = () => {
    if (typeSel.value === "custom") {
      const m = /@([^:/?#]+)(?::(\d+))?/.exec(f.url.value);
      return { host: m ? m[1] : "", port: m ? m[2] || "" : "" };
    }
    return { host: f.host.value.trim(), port: f.port.value.trim() || String(S.drivers[typeSel.value]?.port || "") };
  };
  const ssh = sshEditor(c.ssh, dbTarget);

  // Tabs: General | SSH / Jump hosts
  const panes = { general: form, ssh: ssh.el };
  const tabBtns = {};
  const showTab = name => {
    for (const [k, p] of Object.entries(panes)) { p.style.display = k === name ? "" : "none"; tabBtns[k].classList.toggle("active", k === name); }
    if (name === "ssh") ssh.preview();
  };
  const tabBar = el("div", { class: "dlg-tabs" },
    tabBtns.general = el("div", { class: "dlg-tab", onclick: () => showTab("general") }, "General"),
    tabBtns.ssh = el("div", { class: "dlg-tab", onclick: () => showTab("ssh") }, "SSH / Jump hosts"));

  const result = el("span", { class: "testres" });
  const update = () => {
    const t = typeSel.value, d = S.drivers[t];
    const show = { host: !["sqlite", "custom"].includes(t), port: !["sqlite", "custom"].includes(t), username: !["sqlite", "custom"].includes(t),
      password: !["sqlite", "custom"].includes(t), options: !["sqlite", "custom"].includes(t), url: t === "custom", database: t !== "custom" };
    for (const [k, v] of Object.entries(show)) f[k]._row.forEach(x => { x.style.display = v ? "" : "none"; });
    f.port.placeholder = d.port ? String(d.port) : "";
    f.database.placeholder = t === "sqlite" ? "C:\\path\\to\\file.db" : "";
    f.database._row[0].textContent = t === "sqlite" ? "File" : "Database";
    if (t === "mssql" && !f.options.value && !existing) f.options.value = d.options || "";
    tabBtns.ssh.style.display = t === "sqlite" ? "none" : "";
    if (t === "sqlite") showTab("general");
  };
  typeSel.addEventListener("change", update);
  showTab("general");
  update();
  const collect = () => {
    const out = {};
    for (const k of ["name", "type", "host", "port", "database", "username", "options", "url", "color", "folder"]) out[k] = f[k].value;
    out.source = (existing && existing.source) || "";
    out.password = existing && !pwTouched ? null : pw.value;
    out.ssh = ssh.collect();
    if (existing) out.id = existing.id;
    return out;
  };
  const buttons = [
    { label: "Test Connection", onClick: async () => {
      result.className = "testres"; result.textContent = collect().ssh.enabled ? "Opening SSH tunnel…" : "Testing…";
      try {
        const r = await wapi("POST", "/connections/test", collect());
        result.className = "testres ok";
        result.textContent = `✓ Connected · ${r.dialect} ${r.version} · ${r.ms} ms${r.route ? "\nvia " + r.route : ""}`;
      } catch (e) { result.className = "testres error"; result.textContent = "✗ " + e.message; }
    } },
    { label: "Cancel", onClick: cl => cl() },
    { label: existing ? "Save" : "Create", class: "primary", onClick: async cl => {
      try {
        const saved = existing ? await wapi("PUT", `/connections/${existing.id}`, collect()) : await wapi("POST", "/connections", collect());
        delete S.meta[saved.id];
        await loadConnections();
        Tree.render();
        cl();
        toast(`Saved ${saved.name}`, "ok");
        if (!existing) Tree.registry.get(`c|${saved.id}`)?.expand();
      } catch (e) { result.className = "testres error"; result.textContent = "✗ " + e.message; }
    } },
  ];
  modal(existing ? `Data source: ${existing.name}` : "New data source", el("div", { class: "conn-dlg" }, tabBar, form, ssh.el), buttons, { left: result });
  setTimeout(() => f.name.focus());
}

async function duplicateConnection(c) {
  try {
    // The server never sends passwords to the browser, so a duplicate starts without one.
    const { id, has_password, ...rest } = c;
    const saved = await wapi("POST", "/connections", { ...rest, name: `${c.name} copy`, password: "" });
    await loadConnections(); Tree.render();
    toast(`Created ${saved.name}${c.has_password ? ". Enter the password in Edit data source." : ""}`, "ok");
  } catch (e) { toast(e.message, "error"); }
}

function copyConnectionDialog(c) {
  const others = S.workspaces.filter(w => w.id !== S.wid);
  const sel = el("select", { style: "width:100%" }, others.map(w => el("option", { value: w.id }, w.name)));
  modal(`Copy ${c.name}`, el("div", { class: "form" }, el("label", {}, "To workspace"), sel), [
    { label: "Cancel", onClick: cl => cl() },
    { label: "Copy", class: "primary", onClick: async cl => {
      try {
        await wapi("POST", `/connections/${c.id}/copy`, { target: sel.value });
        cl();
        toast(`Copied ${c.name} to ${sel.selectedOptions[0].textContent}`, "ok");
      } catch (e) { toast(e.message, "error"); }
    } },
  ]);
}

async function dbeaverImportDialog() {
  const fileInp = el("input", { type: "file", accept: ".dbp", hidden: true });
  const sourceLbl = el("span", { class: "imp-source" }, "No file chosen");
  const search = el("input", { style: "flex:1", placeholder: "Search name, host, folder…" });
  const list = el("div", { class: "imp-list" }, el("div", { class: "grid-empty", style: "white-space:pre-line" },
    "Choose a DBeaver project export (.dbp) to see its connections.\nIn DBeaver: File ▸ Export ▸ DBeaver ▸ Project."));
  const info = el("span", { class: "imp-count" });
  const creds = el("input", { type: "checkbox", checked: true });
  const folders = el("input", { type: "checkbox", checked: true });
  const importBtn = el("button", { class: "primary", disabled: true }, "Import");
  let data = null;
  const selected = new Set();
  const key = x => `${x.project}/${x.id}`;
  const visible = () => {
    const q = search.value.trim().toLowerCase();
    return data.connections.filter(x => !q || [x.name, x.host, x.folder, x.ssh_host, x.database, x.project, x.type]
      .some(v => String(v || "").toLowerCase().includes(q)));
  };
  const typeBadge = t => t ? el("span", { class: `badge t-${t}` }, t) : null;

  function render() {
    list.innerHTML = "";
    const rows = visible();
    const multiProject = new Set(data.connections.map(x => x.project)).size > 1;
    const groups = new Map();
    for (const x of rows) {
      const g = (multiProject ? x.project + " ▸ " : "") + (x.folder ? x.folder.split("/").join(" ▸ ") : "(no folder)");
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(x);
    }
    for (const g of [...groups.keys()].sort(byName)) {
      const items = groups.get(g).sort((a, b) => byName(a.name, b.name));
      const selectable = items.filter(x => !x.unsupported);
      const n = selectable.filter(x => selected.has(key(x))).length;
      const gbox = el("input", { type: "checkbox", checked: n > 0 && n === selectable.length, disabled: !selectable.length,
        onchange: e => { selectable.forEach(x => e.target.checked ? selected.add(key(x)) : selected.delete(key(x))); render(); } });
      gbox.indeterminate = n > 0 && n < selectable.length;
      list.append(el("label", { class: "imp-group" }, gbox, el("span", {}, g), el("span", { class: "imp-n" }, `${items.length}`)));
      for (const x of items) {
        const where = x.ssh ? `via ${x.jumps ? x.jumps + " jump" + (x.jumps > 1 ? "s" : "") + " + " : ""}ssh ${x.ssh_host} → ${x.host}:${x.port}` : `${x.host}${x.port ? ":" + x.port : ""}`;
        list.append(el("label", { class: "imp-row" + (x.unsupported ? " disabled" : ""), title: x.unsupported || `${x.project} / ${x.id}` },
          el("input", { type: "checkbox", disabled: !!x.unsupported, checked: selected.has(key(x)),
            onchange: e => { e.target.checked ? selected.add(key(x)) : selected.delete(key(x)); render(); } }),
          el("span", { class: "imp-name" }, x.name),
          el("span", { class: "imp-where" }, `${where}${x.database ? " / " + x.database : ""}`),
          typeBadge(x.type),
          x.ssh ? el("span", { class: "badge" }, x.jumps ? `ssh +${x.jumps}` : "ssh") : null,
          x.existing ? el("span", { class: "badge t-done", title: "Already imported; importing again updates it" }, "imported") : null,
          x.unsupported ? el("span", { class: "badge t-prod" }, x.unsupported) : null));
      }
    }
    if (!rows.length) list.append(el("div", { class: "grid-empty" }, "No connections match."));
    const total = data.connections.filter(x => !x.unsupported).length;
    info.textContent = `${selected.size} of ${total} selected · ${data.connections.filter(x => x.existing).length} already imported`;
    importBtn.disabled = !selected.size;
    importBtn.textContent = selected.size ? `Import ${selected.size}` : "Import";
  }
  // Reads the connections from an uploaded .dbp (file) or from DBeaver installed on this PC (no file).
  async function load(file = null) {
    list.innerHTML = ""; list.append(el("div", { class: "grid-empty" }, file ? `Reading ${file.name}…` : "Reading DBeaver projects…"));
    try {
      if (file) {
        const res = await fetch(`/api/w/${S.wid}/import/dbeaver/upload`, { method: "POST", body: file,
          headers: { "Content-Type": "application/octet-stream", "X-Jet-Spark": "1", "X-File-Name": encodeURIComponent(file.name) } });
        const j = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(j.error || `${res.status} ${res.statusText}`);
        data = j;
      } else {
        data = await wapi("GET", "/import/dbeaver");
      }
      sourceLbl.textContent = file ? file.name : `Installed DBeaver (${data.workspace})`;
      sourceLbl.title = sourceLbl.textContent;
      selected.clear();
      render();
      search.focus();
    } catch (e) {
      data = null; list.innerHTML = ""; list.append(el("div", { class: "grid-empty error" }, e.message));
      info.textContent = ""; importBtn.disabled = true;
    }
  }
  fileInp.onchange = () => { if (fileInp.files[0]) load(fileInp.files[0]); fileInp.value = ""; };
  const pick = fn => { if (!data) return; visible().filter(x => !x.unsupported).forEach(x => fn(x) ? selected.add(key(x)) : selected.delete(key(x))); render(); };
  search.addEventListener("input", debounce(() => data && render(), 100));

  const close = modal(`Import from DBeaver into “${currentWorkspace().name}”`, el("div", { class: "imp-dlg" },
    el("div", { class: "imp-bar" }, fileInp,
      el("button", { class: "primary", onclick: () => fileInp.click() }, "📂 Choose .dbp file…"), sourceLbl,
      el("button", { onclick: () => load(), title: "Read the projects of DBeaver installed on this PC instead" }, "Installed DBeaver")),
    el("div", { class: "imp-bar" }, search,
      el("button", { onclick: () => pick(() => true), title: "Select every connection shown" }, "Select shown"),
      el("button", { onclick: () => pick(x => !x.existing), title: "Select shown connections that aren't imported yet" }, "New only"),
      el("button", { onclick: () => pick(() => false) }, "Clear")),
    list,
    el("label", { class: "check" }, creds, " Import saved users and passwords (decrypts DBeaver's credentials-config.json; stored in plain text like other Jet Spark passwords)"),
    el("label", { class: "check" }, folders, " Keep DBeaver's folders")),
  [{ label: "Cancel", onClick: c => c() }], { left: info });
  // The Import button lives in the footer next to Cancel.
  importBtn.onclick = async () => {
    importBtn.disabled = true; importBtn.textContent = "Importing…";
    try {
      const r = await wapi("POST", "/import/dbeaver", { archive: data.archive, credentials: creds.checked, folders: folders.checked,
        items: data.connections.filter(x => selected.has(key(x))).map(x => ({ project: x.project, id: x.id })) });
      await loadConnections(); Tree.render();
      const msg = `Imported ${r.imported}${r.updated ? `, updated ${r.updated}` : ""}` +
        (r.failed.length ? `\nNot imported:\n${r.failed.map(f => `• ${f.name}: ${f.error}`).join("\n")}` : "");
      toast(msg, r.failed.length ? "error" : "ok");
      close();
    } catch (e) { toast(e.message, "error"); render(); }
  };
  [...document.querySelectorAll(".modal")].pop().querySelector(".mfoot").append(importBtn);
  setTimeout(() => fileInp.click());  // straight to the file picker
}

async function deleteConnection(c) {
  if (!(await confirmDialog("Delete data source", `Delete "${c.name}"? This removes only the saved settings. The database itself is not touched.`, "Delete", true))) return;
  await wapi("DELETE", `/connections/${c.id}`);
  for (const t of [...S.tabs]) if (t.cid === c.id && t.kind !== "console") Tabs.close(t);
  delete S.meta[c.id];
  await loadConnections(); Tree.render();
}

// ============================================================ history
async function historyDialog() {
  let items;
  try { items = await wapi("GET", "/history"); } catch (e) { toast(e.message, "error"); return; }
  const list = el("div");
  const filter = el("input", { placeholder: "Search history…", style: "width:100%;margin-bottom:8px" });
  let close;
  const render = () => {
    const q = filter.value.toLowerCase();
    list.innerHTML = "";
    const shown = items.filter(h => !q || h.sql.toLowerCase().includes(q)).slice(0, 300);
    for (const h of shown) {
      const c = connById(h.cid);
      list.append(el("div", { class: "hitem", title: "Click to insert into a console", onclick: () => { insertIntoConsole(c ? h.cid : null, null, h.sql.trim().replace(/;?$/, ";")); close(); } },
        el("div", { class: "meta" }, el("span", {}, new Date(h.ts * 1000).toLocaleString()), el("span", {}, c ? c.name : "(deleted data source)"),
          el("span", { class: h.ok ? "" : "error" }, h.ok ? `${h.ms} ms` : "failed")),
        el("code", {}, h.sql)));
    }
    if (!shown.length) list.append(el("div", { style: "color:var(--muted)" }, "No queries yet."));
  };
  filter.addEventListener("input", render);
  render();
  close = modal("Query history", el("div", { class: "history-list" }, filter, list), [
    { label: "Clear history", class: "danger", onClick: async cl => { if (await confirmDialog("Clear history", "Delete all query history?", "Clear", true)) { await wapi("DELETE", "/history"); cl(); } } },
    { label: "Close", class: "primary", onClick: cl => cl() },
  ]);
  setTimeout(() => filter.focus());
}

// ============================================================ files panel
async function loadFolders() {
  S.folders = await wapi("GET", "/folders");
}
function fullPath(folderId, rel) {
  const f = folderById(folderId);
  if (!f) return rel;
  const sep = f.path.includes("\\") ? "\\" : "/";
  return rel ? f.path.replace(/[\\/]+$/, "") + sep + rel.split("/").join(sep) : f.path;
}
const enc = encodeURIComponent;

function fileRootSpec(f) {
  return {
    key: `f|${f.id}|`, label: f.name, icon: f.builtin ? "🗂" : "📁", cls: f.missing ? "dim" : "",
    hint: f.builtin ? "workspace" : f.missing ? "missing" : f.path, title: f.path, autoExpand: f.builtin,
    load: async () => dirSpecs(f.id, ""),
    menu: n => [
      { label: "New file…", action: () => Files.newEntry(f.id, "", "file", n) },
      { label: "New folder…", action: () => Files.newEntry(f.id, "", "dir", n) },
      { label: "Refresh", action: () => n.expand().then(() => n.reload()) },
      { label: "Copy path", action: () => copyText(f.path) },
      f.builtin ? null : "-",
      f.builtin ? null : { label: "Remove from workspace…", action: () => Files.detach(f) },
    ],
  };
}
async function dirSpecs(folderId, rel) {
  const entries = await wapi("GET", `/files/list?folder=${enc(folderId)}&path=${enc(rel)}`);
  return entries.map(e => e.dir ? {
    key: `f|${folderId}|${e.path}`, label: e.name, icon: "📁",
    load: async () => dirSpecs(folderId, e.path),
    menu: n => [
      { label: "New file…", action: () => Files.newEntry(folderId, e.path, "file", n) },
      { label: "New folder…", action: () => Files.newEntry(folderId, e.path, "dir", n) },
      { label: "Refresh", action: () => n.expand().then(() => n.reload()) },
      "-",
      { label: "Rename…", action: () => Files.renameEntry(folderId, e.path) },
      { label: "Delete…", action: () => Files.deleteEntry(folderId, e.path, true) },
      { label: "Copy path", action: () => copyText(fullPath(folderId, e.path)) },
    ],
  } : {
    key: `f|${folderId}|${e.path}`, label: e.name, leaf: true, icon: /\.sql$/i.test(e.name) ? "📜" : "📄",
    title: `${fullPath(folderId, e.path)}\n${(e.size / 1024).toFixed(1)} KB`,
    open: () => openFileTab(folderId, e.path),
    menu: () => [
      { label: "Open", key: "double-click", action: () => openFileTab(folderId, e.path) },
      "-",
      { label: "Rename…", action: () => Files.renameEntry(folderId, e.path) },
      { label: "Delete…", action: () => Files.deleteEntry(folderId, e.path, false) },
      { label: "Copy path", action: () => copyText(fullPath(folderId, e.path)) },
    ],
  });
}

const Files = Object.assign(makeTree("#filesTree", () => S.folders.map(fileRootSpec), ""), {
  // Reload the tree node that shows rel's parent folder (or the folder root).
  reloadParentOf(folderId, rel) {
    const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const n = this.registry.get(`f|${folderId}|${parent}`);
    if (n && n.li.isConnected) n.expand().then(() => n.reload());
  },
  reloadFolder(folderId) {
    const n = this.registry.get(`f|${folderId}|`);
    if (n && n.li.isConnected) n.expand().then(() => n.reload());
    // Subfolders that were open stay open, because reload() re-expands them.
  },
  async newEntry(folderId, parent, kind, node) {
    let name = await promptDialog(kind === "dir" ? "New folder" : "New file", "Name", kind === "dir" ? "" : "untitled.sql");
    if (!name) return;
    name = name.trim();
    if (kind === "file" && !/\.[^./]+$/.test(name)) name += ".sql";
    try {
      const r = await wapi("POST", "/files/create", { folder: folderId, parent, name, kind });
      await node.expand(); await node.reload();
      if (kind === "file") openFileTab(folderId, r.path);
    } catch (e) { toast(e.message, "error"); }
  },
  async renameEntry(folderId, rel) {
    const name = await promptDialog("Rename", "New name", baseName(rel));
    if (!name || name === baseName(rel)) return;
    try {
      const r = await wapi("POST", "/files/rename", { folder: folderId, path: rel, name });
      const moved = p => p === rel ? r.path : p.startsWith(rel + "/") ? r.path + p.slice(rel.length) : null;
      for (const t of S.tabs) {
        const np = t.file && t.file.folder === folderId ? moved(t.file.path) : null;
        if (np) { t.file.path = np; t.title = baseName(np); t.updateTitle(); }
      }
      for (const [k, v] of Object.entries(S.fileBindings)) {
        const [fid, ...rest] = k.split(":");
        const np = fid === folderId ? moved(rest.join(":")) : null;
        if (np) { delete S.fileBindings[k]; S.fileBindings[bindingKey(fid, np)] = v; }
      }
      saveState();
      this.reloadParentOf(folderId, rel);
    } catch (e) { toast(e.message, "error"); }
  },
  async deleteEntry(folderId, rel, isDir) {
    const what = isDir ? `the folder ${baseName(rel)}` : baseName(rel);
    if (!(await confirmDialog("Delete", `Delete ${what}? This can't be undone.${isDir ? "\nOnly empty folders can be deleted." : ""}`, "Delete", true))) return;
    try {
      await wapi("POST", "/files/delete", { folder: folderId, path: rel });
      for (const t of S.tabs) if (t.file && t.file.folder === folderId && t.file.path === rel) this.unlinkTab(t, "deleted");
      delete S.fileBindings[bindingKey(folderId, rel)];
      saveState();
      this.reloadParentOf(folderId, rel);
    } catch (e) { toast(e.message, "error"); }
  },
  // A file's tab stays open as an unsaved console, so its text isn't lost.
  unlinkTab(t, why) {
    t.file = null;
    t.title = `${t.title} (${why})`;
    t.updateTitle();
  },
  attachDialog() {
    const pathInp = el("input", { placeholder: "S:\\reports\\sql", style: "width:100%" });
    const nameInp = el("input", { placeholder: "(folder name)", style: "width:100%" });
    const msg = el("span", { class: "testres error" });
    const go = async close => {
      try {
        await wapi("POST", "/folders", { path: pathInp.value, name: nameInp.value });
        close();
        await loadFolders(); this.render();
      } catch (e) { msg.textContent = e.message; }
    };
    const close = modal("Attach folder", el("div", { class: "form" },
      el("label", {}, "Folder path"), pathInp, el("div", { class: "hint" }, "The folder's full path on this computer. Its files stay where they are."),
      el("label", {}, "Display name"), nameInp),
    [{ label: "Cancel", onClick: c => c() }, { label: "Attach", class: "primary", onClick: c => go(c) }], { left: msg });
    pathInp.addEventListener("keydown", e => { if (e.key === "Enter") go(close); });
    setTimeout(() => pathInp.focus());
  },
  async detach(f) {
    if (!(await confirmDialog("Remove folder", `Remove ${f.name} from this workspace?\nThe folder and its files stay on disk (${f.path}).`, "Remove"))) return;
    try {
      await wapi("DELETE", `/folders/${enc(f.id)}`);
      for (const t of S.tabs) if (t.file && t.file.folder === f.id) this.unlinkTab(t, "folder removed");
      for (const k of Object.keys(S.fileBindings)) if (k.startsWith(f.id + ":")) delete S.fileBindings[k];
      saveState();
      await loadFolders(); this.render();
    } catch (e) { toast(e.message, "error"); }
  },
});

async function openFileTab(folderId, path) {
  const existing = S.tabs.find(t => t.file && t.file.folder === folderId && t.file.path === path);
  if (existing) return Tabs.activate(existing);
  let f;
  try { f = await wapi("GET", `/files/read?folder=${enc(folderId)}&path=${enc(path)}`); }
  catch (e) { toast(e.message, "error"); return; }
  const b = S.fileBindings[bindingKey(folderId, path)];
  const cid = b && connById(b.cid) ? b.cid : (S.active?.cid && connById(S.active.cid) ? S.active.cid : S.conns[0]?.id || null);
  return openConsole({ cid, schema: b && b.cid === cid ? b.schema : null, sql: f.content,
    file: { folder: folderId, path: f.path }, fileMeta: { mtime: f.mtime, eol: f.eol, bom: f.bom } });
}

// Reopen a console saved in the workspace state. File tabs are read from disk again, unless they had unsaved changes.
async function restoreConsole(c) {
  const cid = connById(c.cid) ? c.cid : null;
  if (!c.file) return openConsole({ ...c, cid });
  if (!folderById(c.file.folder)) return;
  let f = null;
  try { f = await wapi("GET", `/files/read?folder=${enc(c.file.folder)}&path=${enc(c.file.path)}`); } catch { /* handled below */ }
  if (!f && c.draft == null) { toast(`${c.file.path} no longer exists, so its tab wasn't reopened.`); return; }
  const draft = c.draft != null;
  const t = openConsole({ ...c, cid, sql: draft ? c.draft : f.content,
    fileMeta: draft ? (c.fileMeta || { mtime: f?.mtime ?? null, eol: "\n", bom: false }) : { mtime: f.mtime, eol: f.eol, bom: f.bom } });
  if (draft) t.setDirty(true);
}

// ============================================================ workspaces
const currentWorkspace = () => S.workspaces.find(w => w.id === S.wid);
async function goToWorkspace(id) {
  if (!(await resolveAllPending("switching workspace"))) { $("#wsSelect").value = S.wid; return; }
  leaving = true;
  persistState().finally(() => { location.search = `?w=${enc(id)}`; });
}
function renderWorkspaceSelect() {
  const sel = $("#wsSelect");
  sel.innerHTML = "";
  for (const w of S.workspaces) sel.append(el("option", { value: w.id }, w.name));
  sel.value = S.wid;
  const w = currentWorkspace();
  document.title = w ? `${w.name} · Jet Spark` : "Jet Spark";
  sel.title = w ? `Workspace folder: ${w.path}` : "";
}
async function newWorkspace() {
  const name = await promptDialog("New workspace", "Name", "");
  if (!name) return;
  try { const w = await api("POST", "/api/workspaces", { name }); goToWorkspace(w.id); }
  catch (e) { toast(e.message, "error"); }
}
async function renameWorkspace() {
  const w = currentWorkspace();
  const name = await promptDialog("Rename workspace", "Name", w.name);
  if (!name || name === w.name) return;
  try {
    const r = await api("PUT", `/api/workspaces/${enc(S.wid)}`, { name });
    Object.assign(w, r);
    await loadFolders(); Files.render();  // the built-in folder's path changes with the name
    renderWorkspaceSelect();
  } catch (e) { toast(e.message, "error"); }
}
function deleteWorkspace() {
  const w = currentWorkspace();
  if (S.workspaces.length < 2) { toast("You can't delete the only workspace.", "error"); return; }
  const inp = el("input", { style: "width:100%", placeholder: w.name });
  const msg = el("span", { class: "testres error" });
  modal("Delete workspace", el("div", { style: "max-width:480px" },
    el("p", {}, `This permanently deletes the "${w.name}" workspace: its data sources, query history, and every file in its own folder:`),
    el("p", {}, el("code", {}, w.path)),
    el("p", {}, "Attached folders aren't touched. Type the workspace name to confirm."), inp), [
    { label: "Cancel", onClick: c => c() },
    { label: "Delete workspace", class: "primary danger", onClick: async c => {
      if (inp.value.trim() !== w.name) { msg.textContent = "The name doesn't match."; return; }
      try {
        await api("DELETE", `/api/workspaces/${enc(S.wid)}`);
        stateReady = false;  // nothing left to save
        c();
        location.search = `?w=${enc(S.workspaces.find(x => x.id !== S.wid).id)}`;
      } catch (e) { msg.textContent = e.message; }
    } },
  ], { left: msg });
  setTimeout(() => inp.focus());
}

// ============================================================ startup
// ============================================================ updates
/* Checks GitHub for a newer release (see updater.py) and offers it in a bar under the toolbar.
   The desktop build downloads and installs it; a copy run from source links to the release page. */
const Updates = {
  info: null,
  async check(manual = false) {
    let info;
    try { info = await api("GET", `/api/update${manual ? "?force=1" : ""}`); }
    catch (e) { if (manual) toast(`Couldn't check for updates: ${e.message}`, "error"); return; }
    this.info = info;
    $("#btnVersion").textContent = `v${info.current}`;
    if (info.update || (manual && info.newer)) this.show();
    else if (manual) {
      if (info.disabled) toast("Update checks are turned off (JETSPARK_NO_UPDATE_CHECK).");
      else if (info.error) toast(`Couldn't check for updates: ${info.error}`, "error");
      else toast(`You have the latest version (${info.current}).`, "ok");
    }
  },
  bar(...kids) {
    const bar = $("#updateBar");
    bar.replaceChildren(...kids);
    bar.hidden = false;
    document.body.classList.add("has-update");
  },
  hide() { $("#updateBar").hidden = true; document.body.classList.remove("has-update"); },
  show() {
    const i = this.info;
    this.bar(
      el("span", {}, "⚡ ", el("b", {}, `Jet Spark ${i.latest}`), ` is available. You have ${i.current}.`),
      el("button", { onclick: () => this.notes() }, "What's new"),
      el("button", { class: "primary", onclick: () => this.install() }, i.can_install ? "Update now" : "Download"),
      el("button", { onclick: async () => { await api("POST", "/api/update/skip", { version: i.latest }).catch(() => {}); this.hide(); } }, "Skip this version"),
      el("span", { class: "spacer" }),
      el("button", { class: "icon", title: "Remind me next time", onclick: () => this.hide() }, "✕"));
  },
  notes() {
    const i = this.info;
    modal(`What's new in ${i.name || i.latest}`,
      el("div", { class: "release-notes" }, i.notes || "No release notes."),
      [{ label: "Close", onClick: c => c() }],
      { left: el("a", { href: "#", onclick: e => { e.preventDefault(); openUrl(i.url); } }, "View on GitHub") });
  },
  async install() {
    const i = this.info;
    if (!i.can_install) { openUrl(i.url); return; }
    if (!(await confirmDialog("Update Jet Spark",
      `Download and install Jet Spark ${i.latest}?\n\nJet Spark restarts when the download finishes. Your open consoles and unsaved files are kept.`,
      "Update"))) return;
    try { await api("POST", "/api/update/download"); }
    catch (e) { toast(`Couldn't download the update: ${e.message}`, "error"); return; }
    const label = el("span", {}, `Downloading Jet Spark ${i.latest}…`);
    this.bar(label);
    for (;;) {
      await new Promise(r => setTimeout(r, 400));
      let p;
      try { p = await api("GET", "/api/update/progress"); } catch { continue; }
      if (p.state === "downloading") {
        const pct = p.total ? ` ${Math.floor(100 * p.done / p.total)}%` : ` ${(p.done / 1048576).toFixed(1)} MB`;
        label.textContent = `Downloading Jet Spark ${i.latest}…${pct}`;
      } else if (p.state === "ready") break;
      else { toast(`Couldn't download the update: ${p.error || "unknown error"}`, "error"); this.show(); return; }
    }
    this.restart();
  },
  async restart() {
    if (!(await resolveAllPending("updating"))) {
      this.bar(el("span", {}, `Jet Spark ${this.info.latest} is ready to install.`),
        el("button", { class: "primary", onclick: () => this.restart() }, "Restart and update"));
      return;
    }
    leaving = true;
    await persistState();
    try { await api("POST", "/api/update/apply"); }
    catch (e) { leaving = false; toast(`Couldn't install the update: ${e.message}`, "error"); return; }
    this.bar(el("span", {}, "Restarting Jet Spark…"));
    window.pywebview.api.quit();
  },
};
function openUrl(url) {
  if (window.pywebview?.api?.open_url) window.pywebview.api.open_url(url);
  else window.open(url, "_blank", "noopener");
}

async function init() {
  let state;
  try {
    S.drivers = await api("GET", "/api/drivers");
    const reg = await api("GET", "/api/workspaces");
    S.workspaces = reg.workspaces;
    const want = new URLSearchParams(location.search).get("w");
    S.wid = S.workspaces.some(w => w.id === want) ? want : reg.last_active || S.workspaces[0].id;
    history.replaceState(null, "", `?w=${enc(S.wid)}`);
    wapi("POST", "/activate").catch(() => {});
    await Promise.all([loadConnections(), loadFolders()]);
    state = await wapi("GET", "/state");
  } catch (e) {
    toast(`Can't reach the Jet Spark server: ${e.message}`, "error");
    return;
  }
  renderWorkspaceSelect();
  Tree.render();
  Files.render();

  $("#wsSelect").onchange = e => goToWorkspace(e.target.value);
  $("#btnWsMenu").onclick = e => {
    const r = e.currentTarget.getBoundingClientRect();
    showMenu(r.left, r.bottom + 2, [
      { label: "New workspace…", action: newWorkspace },
      { label: "Rename workspace…", action: renameWorkspace },
      { label: "Copy workspace folder path", action: () => copyText(currentWorkspace().path) },
      { label: "Import from DBeaver…", action: () => dbeaverImportDialog() },
      "-",
      { label: "Delete workspace…", disabled: S.workspaces.length < 2, action: deleteWorkspace },
    ]);
  };
  $("#btnAttach").onclick = () => Files.attachDialog();
  $("#btnFilesRefresh").onclick = async () => { await loadFolders(); Files.render(); };
  dragSplitter($("#sideSplit"), ev => {
    const box = $("#explorer").getBoundingClientRect();
    $("#filesPanel").style.height = Math.max(60, Math.min(box.bottom - ev.clientY, box.height - 120)) + "px";
  });
  document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      const t = S.active;
      if (t && t.kind === "console") e.shiftKey ? t.saveAs() : t.save();
    }
  }, true);

  $("#btnNewConn").onclick = () => connectionDialog();
  $("#btnNewConsole").onclick = () => {
    const sel = Tree.selected?.key?.split("|");
    const cid = sel && sel[1] && connById(sel[1]) ? sel[1] : (S.active?.cid || S.conns[0]?.id);
    const schema = sel && sel[0] === "s" ? sel[2] : null;
    openConsole({ cid, schema });
  };
  $("#btnHistory").onclick = historyDialog;
  $("#btnRefresh").onclick = () => {
    const n = Tree.selected;
    if (n && !n.leaf) { S.completion = {}; n.expand().then(() => n.reload()); }
    else loadConnections().then(() => Tree.render());
  };
  $("#btnCollapse").onclick = () => Tree.roots.forEach(r => r.collapse());
  $("#treeFilter").addEventListener("input", debounce(async e => {
    const q = e.target.value.trim().toLowerCase();
    if (q) await loadAllFolders(Tree.roots);
    Tree.roots.forEach(r => r.filter(q));
  }, 150));
  $("#btnImport").onclick = () => dbeaverImportDialog();
  dragSplitter($("#vsplit"), ev => { $("#explorer").style.width = Math.max(160, Math.min(ev.clientX, 700)) + "px"; },
    () => S.active?.ed?.refresh());
  window.addEventListener("resize", debounce(() => S.active?.ed?.refresh(), 100));
  document.addEventListener("keydown", e => {
    if (e.key === "F4" && Tree.selected?.open && !e.target.closest("input, textarea, .CodeMirror")) {
      e.preventDefault(); Tree.selected.open();
    }
  });

  // Reopen this workspace's consoles and files.
  S.fileBindings = state.fileBindings || {};
  let saved = state.consoles || [], imported = false;
  if (!saved.length) {  // one-time import of consoles an older version kept in this browser
    try { saved = JSON.parse(localStorage.getItem(LS_CONSOLES) || "[]"); } catch { saved = []; }
    imported = saved.length > 0;
    localStorage.removeItem(LS_CONSOLES); localStorage.removeItem(LS_ACTIVE);
  }
  for (const c of saved) await restoreConsole(c);
  const act = S.tabs.find(t => t.id === state.activeTab);
  if (act) Tabs.activate(act);
  stateReady = true;
  if (imported) persistState();
  // A fresh workspace with just the demo: show its tables. Only for SQLite (a local file); a server
  // data source is never connected at startup.
  if (!saved.length && S.conns.length === 1 && S.conns[0].type === "sqlite") Tree.roots[0]?.expand();

  $("#btnVersion").onclick = () => Updates.check(true);
  setTimeout(() => Updates.check(), 3000);  // after startup settles; the server caches the answer
  setInterval(() => { if ($("#updateBar").hidden) Updates.check(); }, 6 * 3600 * 1000);
}

init();
