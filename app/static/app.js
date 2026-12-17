/* ENG Tracker front end. No dependencies; every string is inserted as text (never innerHTML).
   Keyboard-first: see showHelp() for the shortcut list. */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const view = $("#view"), dlg = $("#dlg");
let META = null;
let pageKeys = {};   // single-key shortcuts for the page currently shown
let current = "";    // current route ("" = dashboard)

// ---------------------------------------------------------------- helpers
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(kid));
  }
  return el;
}
const kb = k => h("kbd", {}, k);

async function api(method, url, body) {
  const res = await fetch(url, {
    method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(msg, ok) {
  const t = $("#toast");
  t.textContent = msg; t.className = ok ? "ok" : ""; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 4500);
}
const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message); } };

const fmt = s => (s ? s.replace("T", " ").slice(0, 16) : "");
const qs = o => new URLSearchParams(Object.fromEntries(Object.entries(o).filter(([, v]) => v))).toString();
const norm = s => (s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

function ageText(from) {
  if (!from) return "";
  const mins = Math.max(0, Math.round((Date.now() - new Date(from).getTime()) / 60000));
  if (mins < 60) return mins + "m";
  if (mins < 2880) return Math.round(mins / 60) + "h";
  return Math.round(mins / 1440) + "d";
}
function durText(a, b) {
  const mins = Math.max(0, Math.round((new Date(b) - new Date(a)) / 60000));
  return mins < 60 ? mins + " min" : `${Math.floor(mins / 60)}h ${mins % 60}m`;
}
const STATUS_CLASS = { "Open": "b-bad", "In Progress": "b-info", "Waiting on Vendor": "b-warn", "Monitoring": "b-gray", "Resolved": "b-ok" };
const statusBadge = s => h("span", { class: "badge " + (STATUS_CLASS[s] || "b-gray") }, s);
const lastEngineer = () => localStorage.getItem("eng") || "";

// Forms default to "now" on the server's clock (the same clock the log timestamps use), even if the
// browser's timezone differs or the page has been open for hours.
let clockSkew = 0;
const localISO = ms => { const d = new Date(ms), p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; };
const nowStr = () => localISO(Date.now() + clockSkew);
async function loadMeta() {
  META = await api("GET", "/api/meta");
  clockSkew = new Date(META.now).getTime() - new Date(localISO(Date.now())).getTime();
}

// Case-insensitive lookups into the equipment list / last logged versions.
const lookup = { meta: null, info: null, last: null, loc: null };
function lookups() {
  if (lookup.meta !== META) {
    lookup.meta = META;
    lookup.info = new Map(Object.entries(META.equipment_info || {}).map(([k, v]) => [k.toLowerCase(), v]));
    lookup.last = new Map(Object.entries(META.last_versions || {}).map(([k, v]) => [k.toLowerCase(), v]));
    lookup.loc = new Map(Object.entries(META.last_locations || {}).map(([k, v]) => [k.toLowerCase(), v]));
  }
  return lookup;
}
const equipInfo = name => lookups().info.get((name || "").trim().toLowerCase()) || null;
const equipItems = () => META.equipment.map(n => { const i = equipInfo(n);
  return { value: n, sub: i ? [i.location, i.model].filter(Boolean).join(" · ") : "" }; });
/** Versions worth suggesting as "version from": what was last logged, then what the inventory reports. */
function versionChoices(name) {
  const out = [], seen = new Set();
  const add = (v, sub) => { if (v && !seen.has(v)) { seen.add(v); out.push({ value: v, sub }); } };
  add(lookups().last.get((name || "").trim().toLowerCase()), "last logged");
  const info = equipInfo(name);
  if (info) info.components.forEach(c => add(c.sw, c.label));
  return out;
}

// ---------------------------------------------------------------- keyboard-friendly building blocks
/** Make an element a keyboard-reachable "row": Tab/arrow to it, Enter or Space to open. */
function activatable(el, fn) {
  el.tabIndex = 0; el.dataset.row = "1";
  el.addEventListener("click", fn);
  el.addEventListener("keydown", e => {
    if (e.target === el && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); fn(e); }
  });
  return el;
}

function focusables(scope) {
  return [...scope.querySelectorAll("input, select, textarea, button, summary, [tabindex]")]
    .filter(x => x.tabIndex >= 0 && !x.disabled && !x.hidden && x.type !== "hidden" && x.offsetParent !== null);
}
function focusNext(el) {
  const f = focusables(el.closest(".qfwrap, dialog") || document.body), i = f.indexOf(el);
  if (i >= 0 && f[i + 1]) f[i + 1].focus();
}

let comboSeq = 0;
/**
 * Type-ahead field. Type a few letters (any order, punctuation ignored: "mv 03" finds NEU-MV-03),
 * Tab or Enter takes the highlighted suggestion, ↑/↓ browse, Esc closes. A name that isn't in the list is
 * simply kept (and joins the list when saved). `items` may be a function so lists are always current.
 */
function combo({ items, value = "", placeholder = "", flagNew = false, autoAccept = true }) {
  const id = "cb" + ++comboSeq;
  const input = h("input", { type: "text", role: "combobox", autocomplete: "off", spellcheck: "false", placeholder, value,
    "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": id });
  const list = h("div", { class: "cb-list", id, role: "listbox", hidden: true });
  const root = h("div", { class: "cb" }, input, list);
  let shown = [], active = -1, committed = value.trim();
  const handlers = [];
  const all = () => (typeof items === "function" ? items() : items || []).map(x => (typeof x === "string" ? { value: x } : x));

  function rank(it, q) {
    const n = norm(it.value), words = it.value.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    let score = 0;
    for (const t of q.toLowerCase().split(/\s+/).map(norm).filter(Boolean)) {
      if (!n.includes(t)) return null;
      score += n.startsWith(t) ? 0 : words.some(w => w.startsWith(t)) ? 1 : 2;
    }
    return score;
  }
  function paint() {
    list.replaceChildren(...shown.map((it, i) => h("div", { class: "cb-opt", role: "option", id: `${id}o${i}`, "aria-selected": String(i === active),
      onmousedown: e => { e.preventDefault(); pick(it); } }, h("span", {}, it.value), it.sub && h("span", { class: "sub" }, it.sub))));
    list.hidden = !shown.length;
    input.setAttribute("aria-expanded", String(!list.hidden));
    if (active >= 0) { input.setAttribute("aria-activedescendant", `${id}o${active}`); list.children[active].scrollIntoView({ block: "nearest" }); }
    else input.removeAttribute("aria-activedescendant");
    flag();
  }
  function compute(showAll) {
    const q = input.value.trim();
    let rows = all();
    if (q && !showAll) rows = rows.map(it => [rank(it, q), it]).filter(([s]) => s !== null)
      .sort((a, b) => a[0] - b[0] || a[1].value.length - b[1].value.length).map(x => x[1]);
    shown = rows.slice(0, showAll ? 12 : 8);
    if (!shown.length) active = -1;
    else if (showAll) active = Math.max(0, shown.findIndex(it => it.value === input.value));
    else if (q && autoAccept) { const ex = shown.findIndex(it => norm(it.value) === norm(q)); active = ex >= 0 ? ex : 0; }
    else active = -1;
    paint();
  }
  const close = () => { shown = []; active = -1; paint(); };
  const isNew = () => { const v = input.value.trim(); return !!v && !all().some(it => norm(it.value) === norm(v)); };
  const flag = () => { if (flagNew) root.toggleAttribute("data-new", isNew() && list.hidden); };
  function commit() {
    const v = input.value.trim();
    if (flagNew && v) { const hit = all().find(it => norm(it.value) === norm(v)); if (hit) input.value = hit.value; }  // canonical spelling
    flag();
    if (input.value.trim() !== committed) { committed = input.value.trim(); handlers.forEach(fn => fn(committed)); }
  }
  function pick(it) { input.value = it.value; close(); commit(); }

  input.addEventListener("input", () => { flag(); compute(false); });
  input.addEventListener("focus", () => input.select());
  input.addEventListener("blur", () => { close(); commit(); });
  input.addEventListener("keydown", e => {
    const open = !list.hidden;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) return compute(true);
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length; return paint();
    }
    if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); return close(); }
    const take = open && active >= 0 && shown[active] && shown[active].value !== input.value;
    if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
      const plain = !e.ctrlKey && !e.metaKey;
      if (open) {
        // First Enter only settles the dropdown (accept the highlighted item, or just close it); it never submits.
        if (active >= 0 && shown[active]) pick(shown[active]); else close();
        if (plain) { e.preventDefault(); e.stopPropagation(); }   // a second Enter then saves the form
        return;  // Ctrl+Enter = accept, then let the form save
      }
      return;  // list already closed: Enter reaches the form, which saves
    }
    if (e.key === "Tab" && !e.altKey && !e.ctrlKey && !e.metaKey) { if (take && !e.shiftKey) pick(shown[active]); else if (open) close(); }
  });

  root.input = input; root.focusEl = input;
  root.getValue = () => input.value.trim();
  root.setValue = v => { input.value = v || ""; committed = input.value.trim(); flag(); };
  root.onCommit = fn => handlers.push(fn);
  root.onChange = root.onCommit;
  flag();
  return root;
}

// ---------------------------------------------------------------- record type definitions
// field: [key, label, type, opts].  types: text, dt, area, select, issue, equip, version, list:<locations|engineers|vendors>
// opts: req, def, w:2 (wide), full, more (hidden under "More options" in the quick form), showIf, opts (for select)
const PERSON_KEY = { changes: "engineer", issues: "owner", access: "authorized_by" };
const QUICK = [["changes", "Change", "1"], ["issues", "Issue", "2"], ["access", "Vendor access", "3"]];
const DEFS = {
  changes: {
    title: "Change", plural: "Changes",
    fields: () => [
      ["equipment", "Equipment", "equip", { req: 1, w: 2 }],
      ["from_version", "Version from", "version"],
      ["to_version", "Version to", "text"],
      ["summary", "What was done", "text", { w: 2 }],
      ["location", "Location", "list:locations", { req: 1 }],
      ["engineer", "Engineer", "list:engineers", { req: 1, def: lastEngineer() }],
      ["occurred_at", "When it happened", "dt", { req: 1, def: nowStr(), more: 1 }],
      ["change_type", "Type of change", "select", { opts: META.change_types, more: 1 }],
      ["ticket", "Ticket / reference", "text", { more: 1 }],
    ],
  },
  issues: {
    title: "Issue", plural: "Issues",
    fields: () => [
      ["title", "Issue", "text", { req: 1, w: 2 }],
      ["status", "Status", "select", { req: 1, opts: META.issue_statuses, def: "Open" }],
      ["equipment", "Equipment", "equip"],
      ["location", "Location", "list:locations"],
      ["owner", "Owner (engineer)", "list:engineers", { def: lastEngineer() }],
      ["vendor", "Vendor", "list:vendors"],
      ["opened_at", "Opened", "dt", { req: 1, def: nowStr(), more: 1 }],
      ["vendor_ticket", "Vendor ticket / case #", "text", { more: 1 }],
      ["waiting_since", "Waiting on vendor since", "dt", { more: 1, showIf: v => v.status === "Waiting on Vendor" }],
      ["description", "Description", "area", { full: 1, more: 1 }],
    ],
  },
  access: {
    title: "Vendor access", plural: "Vendor Access",
    fields: () => [
      ["vendor", "Vendor", "list:vendors", { req: 1 }],
      ["method", "Access method", "select", { req: 1, opts: META.access_methods, def: META.access_methods[0] }],
      ["reason", "Reason / work performed", "text", { req: 1, w: 2 }],
      ["authorized_by", "Authorized / supervised by", "list:engineers", { req: 1, def: lastEngineer() }],
      ["equipment", "System / equipment", "equip"],
      ["location", "Location", "list:locations"],
      ["vendor_person", "Vendor technician", "text"],
      ["start_at", "Start", "dt", { req: 1, def: nowStr(), more: 1 }],
      ["end_at", "End (blank = still in progress)", "dt", { more: 1 }],
      ["ticket", "Vendor ticket / case #", "text", { more: 1 }],
      ["issue_id", "Related issue", "issue", { more: 1 }],
    ],
  },
};

// ---------------------------------------------------------------- form widgets & engine
function widget(type, key, val, opts = {}) {
  if (type.startsWith("list:")) { const list = type.slice(5); return combo({ items: () => META.lists[list], value: val || "", flagNew: true }); }
  if (type === "equip") return combo({ items: equipItems, value: val || "", flagNew: true });
  if (type === "version") return combo({ items: opts.items, value: val || "", autoAccept: false });
  if (type === "select") {
    const s = h("select", {}, !opts.req && h("option", { value: "" }, "—"), opts.opts.map(o => h("option", { value: o }, o)));
    s.value = val || ""; s.getValue = () => s.value; s.setValue = v => { s.value = v || ""; };
    s.onChange = fn => s.addEventListener("change", fn); s.focusEl = s; return s;
  }
  if (type === "issue") {
    const s = h("select", {}, h("option", { value: "" }, "— none —"));
    api("GET", "/api/issues").then(rows => {
      rows.forEach(r => s.append(h("option", { value: r.id }, `#${r.id} ${r.title} (${r.status})`)));
      s.value = val || "";
    });
    s.getValue = () => s.value; s.setValue = v => { s.value = v || ""; }; s.focusEl = s; return s;
  }
  // single-line unless it's long text already holding line breaks (older entries) or explicitly an area
  const multi = type === "area" || (typeof val === "string" && val.includes("\n"));
  const el = multi ? h("textarea", { rows: 3 }) : h("input", { type: type === "dt" ? "datetime-local" : "text" });
  el.value = val || ""; el.getValue = () => el.value.trim(); el.setValue = v => { el.value = v || ""; };
  el.onChange = fn => el.addEventListener("change", fn); el.focusEl = el; return el;
}

/**
 * Build a record form. compact = quick-entry layout (essentials up front, the rest under "More options").
 * Enter in any single-line field saves; Ctrl+Enter saves "and repeat" (keeps the values); Alt+M toggles More.
 */
function makeForm(kind, { rec = null, prefill = {}, compact = false, sticky = [], onSubmit } = {}) {
  const def = DEFS[kind], editing = !!rec, fields = def.fields();
  const inputs = {}, labels = {};
  const grid = () => h("div", { class: "form qf" + (compact ? " compact" : "") });
  const main = grid(), moreGrid = grid();
  const details = h("details", { class: "more" }, h("summary", { tabindex: "-1" }, "More options ", kb("Alt+M")), moreGrid);
  const values = () => Object.fromEntries(Object.entries(inputs).map(([k, w]) => [k, w.getValue()]));
  const refresh = () => { const v = values(); for (const f of fields) if (f[3] && f[3].showIf) labels[f[0]].hidden = !f[3].showIf(v); };

  for (const [key, label, type, o = {}] of fields) {
    const init = editing ? rec[key] : (key in prefill ? prefill[key] : o.def);
    const w = widget(type, key, init, type === "version" ? { items: () => versionChoices(inputs.equipment ? inputs.equipment.getValue() : "") } : o);
    inputs[key] = w;
    labels[key] = h("label", { class: (o.full ? "full " : "") + (o.w === 2 ? "w2" : "") }, h("span", { class: o.req ? "req" : "" }, label), w);
    (compact && o.more ? moreGrid : main).append(labels[key]);
    if (w.onChange && type === "select") w.onChange(refresh);
  }
  if (!editing) {
    inputs.note = widget("area", "note", "", {});
    (compact ? moreGrid : main).append(h("label", { class: "full" }, h("span", {}, "Notes (optional — more can be added any time)"), inputs.note));
  }
  const hasMore = compact && moreGrid.children.length > 0;
  const el = h("div", { class: "qfwrap" }, main, hasMore && details);
  refresh();

  // Picking equipment fills location / vendor / "version from" — unless the person already typed their own.
  if (!editing && inputs.equipment && inputs.equipment.onCommit) {
    // `sticky` fields (kept on purpose by "save & keep values") are replaced by a known value but never blanked
    const auto = {};
    for (const f of sticky) if (prefill[f]) auto[f] = prefill[f];
    const setIfAuto = (f, v) => { const w = inputs[f]; if (!w) return;
      if (!v && sticky.includes(f)) return;
      const cur = w.getValue(); if (!cur || cur === auto[f]) { w.setValue(v || ""); auto[f] = v || ""; } };
    var fill = () => {
      const name = inputs.equipment.getValue(), info = equipInfo(name);
      // the equipment's own location, else wherever it was last logged
      setIfAuto("location", (info && info.location) || lookups().loc.get(name.toLowerCase()));
      setIfAuto("vendor", info && info.vendor);
      if (kind === "changes") setIfAuto("from_version", (versionChoices(name)[0] || {}).value);
    };
    inputs.equipment.onCommit(fill);
    fill();
  }

  let busy = false;
  async function submit(opts = {}) {
    if (busy) return false;
    const v = values();
    Object.values(labels).forEach(l => l.classList.remove("invalid"));
    const miss = fields.filter(f => f[3] && f[3].req && !v[f[0]] && !labels[f[0]].hidden);
    if (miss.length) {
      miss.forEach(f => labels[f[0]].classList.add("invalid"));
      if (labels[miss[0][0]].closest("details")) details.open = true;
      const first = inputs[miss[0][0]]; (first.focusEl || first).focus();
      toast(`${miss.map(f => f[1].replace(/ \(.*\)/, "")).join(", ")} required`);
      return false;
    }
    busy = true;
    try { return await onSubmit(v, opts); } catch (e) { toast(e.message); return false; } finally { busy = false; }
  }

  el.addEventListener("focusin", e => { if (e.target.matches('input[type="text"]')) e.target.select(); });
  // a field flagged "required" un-flags itself as soon as it has a value
  const clearInvalid = e => { const l = e.target.closest && e.target.closest("label.invalid"); if (l && (e.target.value || "").trim()) l.classList.remove("invalid"); };
  ["input", "change", "focusout"].forEach(t => el.addEventListener(t, clearInvalid));
  el.addEventListener("keydown", e => {
    if (e.defaultPrevented) return;
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit({ repeat: true }); return; }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !["TEXTAREA", "BUTTON", "SUMMARY", "A"].includes(e.target.tagName)) {
      e.preventDefault(); submit({ repeat: false }); return;
    }
    if (e.altKey && e.code === "KeyM" && hasMore) {
      e.preventDefault(); details.open = !details.open;
      if (details.open) { const f = focusables(moreGrid)[0]; f && f.focus(); } else if (el.contains(document.activeElement) && document.activeElement.offsetParent === null) focusables(main)[0].focus();
    }
  });
  return {
    el, inputs, values, submit,
    focus: () => { const f = inputs[fields[0][0]]; (f.focusEl || f).focus(); },
    open: () => { details.open = true; },
  };
}

// ---------------------------------------------------------------- quick entry: one interface for change / issue / vendor access
let lastSaved = null;   // the most recent quick-entry record, for undo
async function undoLast() {
  if (!lastSaved) { toast("Nothing to undo"); return; }
  const { kind, id } = lastSaved; lastSaved = null;
  await api("DELETE", `/api/${kind}/${id}`); await loadMeta();
  toast("Undone: that record was removed", true); refreshView();
}

function describe(kind, v) {
  if (kind === "changes") return [v.equipment, (v.from_version || v.to_version) && `${v.from_version || "?"} → ${v.to_version || "?"}`].filter(Boolean).join("  ");
  if (kind === "issues") return v.title;
  return `${v.vendor} (${v.method})`;
}

function quickCard({ initial = "changes", prefill = {}, closeOnSave = false, onSaved } = {}) {
  let kind = initial, form = null;
  const tabs = QUICK.map(([k, label, n]) => h("button", { type: "button", role: "tab", tabindex: "-1", onclick: () => setKind(k) }, label, kb("Alt+" + n)));
  const body = h("div", { class: "qbody" });
  const status = h("div", { class: "qstatus", role: "status", "aria-live": "polite" });
  const hint = h("div", { class: "qhint muted" }, [["Enter", "save"], ["Ctrl+Enter", "save & keep values"], ["Tab", "accept suggestion"],
    ["Alt+M", "more options"]].flatMap(([k, t]) => [kb(k), ` ${t}   `]), kb("Esc"), " then ", kb("?"), " all shortcuts");
  const el = h("div", { class: "card qcard" }, h("div", { class: "qtabs", role: "tablist" }, tabs), body, h("div", { class: "qfoot" }, hint, status));

  function carried() {   // what's worth keeping when you flip between Change / Issue / Vendor access
    if (!form) return {};
    const v = form.values(), out = {};
    for (const k of ["equipment", "location", "vendor"]) if (v[k]) out[k] = v[k];
    return { out, person: v[PERSON_KEY[kind]] };
  }
  function setKind(k, over = {}, carry = true, sticky = []) {
    const c = carry ? carried() : {};
    const keep = { ...(c.out || {}) };
    if (c.person) keep[PERSON_KEY[k]] = c.person;
    kind = k;
    tabs.forEach((t, i) => { const on = QUICK[i][0] === k; t.setAttribute("aria-selected", String(on)); t.classList.toggle("on", on); });
    form = makeForm(k, { compact: true, onSubmit: save, sticky, prefill: { ...keep, ...over } });
    body.replaceChildren(form.el);
    form.focus();
  }
  async function save(v, { repeat }) {
    const person = v[PERSON_KEY[kind]];
    if (person) localStorage.setItem("eng", person);
    const saved = kind, label = QUICK.find(q => q[0] === saved)[1], text = describe(saved, v);
    const posting = api("POST", `/api/${saved}`, v);
    const done = res => {
      lastSaved = { kind: saved, id: res.id };
      status.replaceChildren(`✓ ${label} logged: ${text}  `, h("a", { href: "#", onclick: e => { e.preventDefault(); guard(undoLast)(); } }, "Undo ", kb("Alt+Z")));
      onSaved && onSaved(res.id, saved);
    };
    if (closeOnSave && !repeat) {   // dialog: wait for the server, then close
      done(await posting); await loadMeta(); dlg.close(); toast(`✓ ${label} logged: ${text}`, true); return true;
    }
    // Reset the form right away, before the server answers, so typing the next entry can never race the save.
    // Repeat keeps the common values (same version, summary, vendor...) but clears what's per-item.
    const { equipment, from_version, note, ...rest } = v;
    setKind(saved, repeat ? Object.fromEntries(Object.entries(rest).filter(([, x]) => x)) : {}, false, repeat ? ["location"] : []);
    status.replaceChildren(`Saving ${label.toLowerCase()}…`);
    posting.then(async res => { await loadMeta(); done(res); })
      .catch(e => { toast("Not saved: " + e.message); status.replaceChildren(`✗ Not saved: ${e.message}. Your entry is back in the form.`); setKind(saved, v, false); });
    return true;
  }
  setKind(initial, prefill, false);
  return { el, setKind, focus: () => form && form.focus(), get kind() { return kind; } };
}

/** Open quick entry: focus the dashboard's card if we're on it, otherwise a dialog. */
function openQuick(kind = "changes", prefill = {}) {
  if (dlg.open && dlg.quickCard) { dlg.quickCard.setKind(kind, prefill); return; }
  if (current === "" && !dlg.open && dash.root && dash.root.isConnected) {
    dash.quick.setKind(kind, prefill); dash.quick.el.scrollIntoView({ block: "nearest" }); return;
  }
  const q = quickCard({ initial: kind, prefill, closeOnSave: true, onSaved: () => refreshView() });
  showDialog("Quick log", q.el, null, { focus: () => q.focus() });
  dlg.quickCard = q;
}

/** Edit an existing record (all fields visible). */
function openForm(kind, rec, onDone) {
  const form = makeForm(kind, { rec, compact: false, onSubmit: async v => {
    const person = v[PERSON_KEY[kind]]; if (person) localStorage.setItem("eng", person);
    await api("PUT", `/api/${kind}/${rec.id}`, v);
    dlg.close(); await loadMeta(); toast("Saved", true); onDone && onDone(); return true;
  } });
  showDialog("Edit " + DEFS[kind].title.toLowerCase(), form.el, [h("button", { onclick: () => dlg.close() }, "Cancel ", kb("Esc")),
    h("button", { class: "primary", onclick: () => form.submit() }, "Save changes ", kb("Enter"))], { focus: () => form.focus() });
}

// ---------------------------------------------------------------- dialogs
/** opts: focus ("none" | fn), keys {letter: fn} single-key shortcuts while open, submitOnEnter (Enter/Ctrl+Enter clicks the primary button). */
function showDialog(title, body, foot, opts = {}) {
  dlg.quickCard = null; dlg.keys = opts.keys || null; dlg.dataset.enter = opts.submitOnEnter ? "1" : "";
  dlg.replaceChildren(...[
    h("div", { class: "dhead" }, h("h2", { style: "margin:0" }, title), h("button", { class: "small", tabindex: "-1", "aria-label": "Close", onclick: () => dlg.close() }, "✕")),
    h("div", { class: "dbody" }, body), foot && h("div", { class: "dfoot" }, foot)].filter(Boolean));
  if (!dlg.open) dlg.showModal();
  if (opts.focus === "none") { dlg.tabIndex = -1; dlg.focus(); }
  else if (typeof opts.focus === "function") opts.focus();
  else (dlg.querySelector(".dbody input:not([type=checkbox]):not([hidden]), .dbody select, .dbody textarea, .dfoot .primary") || dlg).focus();
}
dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });
dlg.addEventListener("close", () => { dlg.keys = null; dlg.quickCard = null; });
dlg.addEventListener("keydown", e => {
  if (e.defaultPrevented || e.key !== "Enter" || !dlg.dataset.enter) return;
  const t = e.target, mod = e.ctrlKey || e.metaKey;
  if (!mod && !(t.tagName === "INPUT" && !["checkbox", "radio", "file", "button"].includes(t.type))) return;
  const primary = dlg.querySelector(".dfoot .primary");
  if (primary) { e.preventDefault(); primary.click(); }
});

function showHelp() {
  const sections = [
    ["Log something (works on every page)", [["Alt+1 / Alt+2 / Alt+3", "Change / Issue / Vendor access"], ["C  I  V", "the same, when you're not typing"],
      ["Enter", "save and start the next one"], ["Ctrl+Enter", "save but keep the values (e.g. same update on many devices)"],
      ["Tab or Enter", "accept the highlighted suggestion; a new name is simply kept and added"], ["↑ ↓", "browse suggestions"],
      ["Alt+M", "show / hide More options"], ["Alt+Z  (or U)", "undo the last quick log"]]],
    ["Go to", [["D  A  E  L", "Dashboard / Activity / Equipment / Lists"], ["/", "search this page"], ["J K or ↓ ↑", "move through rows"], ["Enter", "open the focused row"],
      ["N", "new item on this page"], ["Esc", "close a dialog, or leave the field you're typing in"], ["?", "this help"]]],
    ["Inside a record or equipment dialog", [["E", "edit"], ["N", "add a note (Ctrl+Enter sends it)"], ["X", "end vendor session"], ["C", "log a change for this equipment"], ["R", "remove / restore equipment"]]],
    ["Equipment page (bulk edit)", [["Space", "tick / untick the focused row"], ["Ctrl+A", "tick everything currently shown (search first to narrow it)"],
      ["B", "set location / vendor on the ticked rows"], ["R", "remove (or restore) the ticked rows"], ["Esc", "clear the selection"]]],
    ["Dashboard rows", [["Enter", "open"], ["X", "end the focused vendor session"]]],
  ];
  showDialog("Keyboard shortcuts", sections.map(([t, rows]) => [h("h2", { style: "margin-top:14px" }, t),
    h("dl", { class: "keys" }, rows.flatMap(([k, d]) => [h("dt", {}, k), h("dd", {}, d)]))]), null, { focus: "none" });
}

// ---------------------------------------------------------------- global keyboard layer
const TYPING_TYPES = /^(text|search|number|date|datetime-local|time|email|url|tel|password|month|week)$/;
function isTyping(t) {
  if (!t || !t.tagName) return false;
  if (t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "SELECT") return true;
  return t.tagName === "INPUT" && TYPING_TYPES.test(t.getAttribute("type") || "text");
}
function moveRow(delta) {
  const root = dlg.open ? dlg : view, rows = [...root.querySelectorAll("[data-row]")];
  if (!rows.length) return false;
  const i = rows.indexOf(document.activeElement && document.activeElement.closest("[data-row]"));
  const next = i < 0 ? (delta > 0 ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, i + delta));
  rows[next].focus(); rows[next].scrollIntoView({ block: "nearest" });
  return true;
}
function focusSearch() {
  const s = (dlg.open ? dlg : view).querySelector("input[type=search]");
  if (s) { s.focus(); return true; }
  return false;
}
const GLOBAL_KEYS = {
  c: () => openQuick("changes"), i: () => openQuick("issues"), v: () => openQuick("access"), n: () => openQuick("changes"),
  d: () => (current === "" ? dash.quick.focus() : (location.hash = "#/")),
  a: () => (location.hash = "#/activity"), e: () => (location.hash = "#/equipment"), l: () => (location.hash = "#/settings"),
  u: () => guard(undoLast)(), "?": showHelp,
};
document.addEventListener("keydown", e => {
  if (e.isComposing) return;
  // Alt shortcuts work everywhere, even while typing.
  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
    const n = { Digit1: 0, Digit2: 1, Digit3: 2 }[e.code];
    if (n !== undefined) { e.preventDefault(); openQuick(QUICK[n][0]); return; }
    if (e.code === "KeyZ") { e.preventDefault(); guard(undoLast)(); return; }
  }
  if (e.key === "Escape") {
    if (!dlg.open && isTyping(e.target)) { e.preventDefault(); e.target.blur(); }
    else if (!dlg.open && pageKeys.escape && pageKeys.escape()) e.preventDefault();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "a" && !dlg.open && !isTyping(e.target) && pageKeys["ctrl+a"]) { e.preventDefault(); pageKeys["ctrl+a"](); return; }
  if (e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (k === "ArrowDown" || k === "j") { if (moveRow(1)) e.preventDefault(); return; }
  if (k === "ArrowUp" || k === "k") { if (moveRow(-1)) e.preventDefault(); return; }
  if (dlg.open) {
    const fn = dlg.keys && dlg.keys[k];
    if (fn) { e.preventDefault(); fn(); } else if (k === "?") { e.preventDefault(); showHelp(); }
    else if (k === "/" && focusSearch()) e.preventDefault();
    return;
  }
  if (k === "/") { if (focusSearch()) e.preventDefault(); return; }
  const fn = pageKeys[k] || GLOBAL_KEYS[k];
  if (fn) { e.preventDefault(); fn(); }
});

// ---------------------------------------------------------------- detail dialog
async function openDetail(kind, id) {
  const r = await api("GET", `/api/${kind}/${id}`);
  const def = DEFS[kind];
  const rows = [];
  for (const [key, label] of def.fields().map(f => [f[0], f[1]]).concat([["created_at", "Logged at"]])) {
    if (!r[key]) continue;
    let v = key.endsWith("_at") || key === "waiting_since" ? fmt(r[key]) : r[key];
    if (key === "issue_id") v = h("a", { href: "#", onclick: e => { e.preventDefault(); openDetail("issues", r.issue_id); } }, "Issue #" + r.issue_id);
    if (key === "status") v = statusBadge(r.status);
    rows.push(h("dt", {}, label.replace(/ \(.*\)/, "")), h("dd", {}, v));
  }
  if (kind === "access" && r.start_at) rows.push(h("dt", {}, "Duration"), h("dd", {}, r.end_at ? durText(r.start_at, r.end_at) : "In progress"));

  const author = h("input", { type: "text", placeholder: "Your name", value: lastEngineer(), list: "eng-list", style: "width:160px" });
  if (!$("#eng-list")) document.body.append(h("datalist", { id: "eng-list" }, META.lists.engineers.map(n => h("option", { value: n }))));
  const body = h("textarea", { rows: 2, placeholder: "Add a note…  (Ctrl+Enter to add)" });
  const addNote = guard(async () => {
    if (!body.value.trim()) return;
    if (author.value.trim()) localStorage.setItem("eng", author.value.trim());
    await api("POST", `/api/${kind}/${id}/notes`, { body: body.value, author: author.value });
    await loadMeta(); openDetail(kind, id); refreshView();
  });
  body.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); addNote(); } });
  author.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); addNote(); } });

  const notes = r.notes.length ? r.notes.map(n => h("div", { class: "note" + (n.system ? " sys" : "") },
    h("div", { class: "meta" }, fmt(n.created_at), n.author ? " · " + n.author : ""), h("div", { class: "body" }, n.body)))
    : [h("p", { class: "muted" }, "No notes yet.")];
  const hist = r.history.map(x => h("div", {}, `${fmt(x.ts)} — ${x.action}` + (x.action === "update"
    ? ": " + Object.entries(x.data).map(([k, c]) => `${k}: "${c.from ?? ""}" → "${c.to ?? ""}"`).join("; ") : "")));

  const doEdit = () => openForm(kind, r, () => { openDetail(kind, id); refreshView(); });
  const doEnd = kind === "access" && !r.end_at ? guard(async () => { await api("POST", `/api/access/${id}/end`); openDetail(kind, id); refreshView(); }) : null;
  const doDelete = guard(async () => {
    if (!confirm("Delete this record? It is hidden from the app but kept in the database audit history.")) return;
    await api("DELETE", `/api/${kind}/${id}`); dlg.close(); refreshView();
  });
  const foot = [
    h("button", { class: "danger", onclick: doDelete }, "Delete"),
    h("span", { style: "flex:1" }),
    doEnd && h("button", { onclick: doEnd }, "End session now ", kb("X")),
    h("button", { class: "primary", onclick: doEdit }, "Edit ", kb("E")),
  ];
  const title = kind === "changes" ? `Change #${id}: ${r.equipment}` : kind === "issues" ? `Issue #${id}` : `Vendor access #${id}: ${r.vendor}`;
  showDialog(title, [
    h("dl", {}, rows),
    h("h2", {}, "Notes"), notes,
    h("div", { style: "display:flex;gap:8px;align-items:start;margin:10px 0 16px" }, h("div", { style: "flex:1" }, body),
      h("div", { style: "display:flex;flex-direction:column;gap:6px" }, author, h("button", { class: "primary", onclick: addNote }, "Add note ", kb("N")))),
    h("details", {}, h("summary", { class: "muted" }, `Edit history (${r.history.length})`), h("div", { class: "hist" }, hist)),
  ], foot, { focus: "none", keys: { e: doEdit, n: () => body.focus(), x: doEnd || undefined } });
}

// ---------------------------------------------------------------- shared table helpers
const COLS = {
  changes: [
    ["When", r => fmt(r.occurred_at), "nowrap"], ["Location", r => r.location], ["Equipment", r => r.equipment],
    ["Version", r => (r.from_version || r.to_version) ? h("span", { class: "ver" }, `${r.from_version || "?"} → ${r.to_version || "?"}`) : ""],
    ["Type", r => r.change_type], ["Engineer", r => r.engineer], ["Summary", r => r.summary], ["📝", r => r.note_count || ""],
  ],
};

function table(kind, rows, cols = COLS[kind], empty = "Nothing here yet.") {
  if (!rows.length) return h("div", { class: "card empty" }, empty);
  return h("div", { class: "tablewrap" }, h("table", {},
    h("thead", {}, h("tr", {}, cols.map(c => h("th", {}, c[0])))),
    h("tbody", {}, rows.map(r => activatable(h("tr", {}, cols.map(c => h("td", { class: c[2] || "" }, c[1](r)))),
      guard(() => openDetail(r.kind || kind, r.id)))))));
}

const filterState = {};
const ALL_KINDS = ["changes", "issues", "access"];
const KIND_BADGE = { changes: ["Change", "b-info"], issues: ["Issue", "b-bad"], access: ["Vendor", "b-warn"] };
const KIND_PLURAL = { changes: "Changes", issues: "Issues", access: "Vendor access" };
const versionText = r => (r.from_version || r.to_version) ? `${r.from_version || "?"} → ${r.to_version || "?"}` : "";
const where = r => [r.location, r.equipment].filter(Boolean).join(" · ");
const who = r => r.engineer || r.owner || r.authorized_by;
const kindBadge = r => h("span", { class: "badge " + KIND_BADGE[r.kind][1] }, KIND_BADGE[r.kind][0]);

function statusCell(r) {
  if (r.kind === "changes") return r.change_type ? h("span", { class: "badge b-gray" }, r.change_type) : "";
  if (r.kind === "issues") return [statusBadge(r.status), r.status !== "Resolved" && h("div", { class: "muted" },
    r.status === "Waiting on Vendor" ? "waiting " + ageText(r.waiting_since) : "open " + ageText(r.opened_at))];
  return r.end_at
    ? [h("span", { class: "badge b-gray" }, "Completed"), h("div", { class: "muted nowrap" }, `${r.method} · ${durText(r.start_at, r.end_at)}`)]
    : [h("span", { class: "badge b-warn live" }, "IN PROGRESS"), h("div", { class: "muted" }, r.method)];
}
function whatCell(r) {
  if (r.kind === "changes") return [versionText(r) && h("span", { class: "ver" }, versionText(r)), r.summary && ` ${r.summary}`];
  if (r.kind === "issues") return [r.title, r.vendor && h("div", { class: "muted" }, `Vendor: ${r.vendor}${r.vendor_ticket ? " #" + r.vendor_ticket : ""}`)];
  return `${r.vendor}${r.vendor_person ? " (" + r.vendor_person + ")" : ""} — ${r.reason}`;
}
const ACTIVITY_COLS = [
  ["When", r => fmt(r.when), "nowrap"], ["Type", kindBadge], ["Status", statusCell], ["Where", where],
  ["What", whatCell], ["Who", who], ["📝", r => r.note_count || ""],
];

// ---------------------------------------------------------------- activity (changes + issues + vendor access)
const defaultActivity = () => ({ types: [...ALL_KINDS], q: "", show: "", location: "", equipment: "", person: "", vendor: "",
  from: "", to: "", around: "", days: "3" });

/** Jump to the Activity tab with some filters preset (used by dashboard tiles and old links). */
function goActivity(preset = {}) {
  filterState.activity = { ...defaultActivity(), ...preset };
  if (location.hash === "#/activity") route(); else location.hash = "#/activity";
}

async function activityView() {
  const st = filterState.activity ||= defaultActivity();
  const results = h("div"), note = h("div", { class: "muted", style: "margin:-4px 0 10px" });
  const opts = arr => [h("option", { value: "" }, "All"), arr.map(x => h("option", { value: x }, x))];
  const sel = (arr, v) => { const s = h("select", {}, opts(arr)); s.value = v || ""; return s; };
  const q = h("input", { type: "search", placeholder: "Search everything…", value: st.q });
  const show = h("select", {}, [["", "Everything"], ["__active", "Issues: not resolved"], ...META.issue_statuses.map(s => [s, "Issues: " + s]),
    ["__open", "Vendor sessions: in progress"]].map(([v, t]) => h("option", { value: v }, t)));
  show.value = st.show;
  const locSel = sel(META.lists.locations, st.location), eqSel = sel(META.equipment, st.equipment);
  const personSel = sel(META.lists.engineers, st.person), vendorSel = sel(META.lists.vendors, st.vendor);
  const from = h("input", { type: "date", value: st.from }), to = h("input", { type: "date", value: st.to });
  const around = h("input", { type: "date", value: st.around });
  const days = h("select", {}, ["1", "2", "3", "7", "14"].map(n => h("option", { value: n }, "± " + n + " day" + (n > 1 ? "s" : ""))));
  days.value = st.days;
  const typeBoxes = ALL_KINDS.map(k => { const cb = h("input", { type: "checkbox" }); cb.checked = st.types.includes(k); return [k, cb]; });
  const exportBox = h("span", { style: "display:flex;gap:6px" });
  const checked = () => typeBoxes.filter(([, cb]) => cb.checked).map(([k]) => k);

  const params = () => {
    const p = { q: q.value, location: locSel.value, equipment: eqSel.value, person: personSel.value, vendor: vendorSel.value, from: from.value, to: to.value };
    if (show.value === "__active") p.active = "1"; else if (show.value === "__open") p.open = "1"; else if (show.value) p.status = show.value;
    return p;
  };
  // Which record types a filter combination can apply to (mirrors the server's narrowing).
  const applicable = p => {
    let k = checked();
    if (p.status || p.active) k = k.filter(x => x === "issues");
    if (p.open) k = k.filter(x => x === "access");
    if (p.vendor) k = k.filter(x => x !== "changes");
    return k;
  };
  const run = guard(async () => {
    const p = params();
    Object.assign(st, { types: checked(), q: p.q, show: show.value, location: p.location, equipment: p.equipment, person: p.person,
      vendor: p.vendor, from: p.from, to: p.to, around: around.value, days: days.value });
    note.textContent = (p.status || p.active || p.open) ? "A status filter shows only the record types that have that status."
      : p.vendor ? "Vendor filter shows issues and vendor access only (changes have no vendor)." : "";
    if (!checked().length) { results.replaceChildren(h("div", { class: "card empty" }, "Tick at least one type above.")); exportBox.replaceChildren(); return; }
    const rows = await api("GET", `/api/timeline?${qs({ ...p, types: checked().join(","), limit: 500 })}`);
    results.replaceChildren(...[table(null, rows, ACTIVITY_COLS, "Nothing matches these filters."),
      rows.length >= 500 && h("p", { class: "muted" }, "Showing the newest 500. Narrow the dates or filters to see older items.")].filter(Boolean));
    exportBox.replaceChildren(...applicable(p).map(k => h("a", { class: "btn", href: `/api/export/${k}.csv?${qs(p)}` }, `⬇ ${KIND_PLURAL[k]} CSV`)));
  });
  const useAround = () => {
    if (!around.value) return;
    const c = new Date(around.value + "T12:00"), n = +days.value, f = new Date(c), t = new Date(c);
    f.setDate(c.getDate() - n); t.setDate(c.getDate() + n);
    from.value = f.toISOString().slice(0, 10); to.value = t.toISOString().slice(0, 10); run();
  };
  let timer;
  q.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  [show, locSel, eqSel, personSel, vendorSel, from, to, ...typeBoxes.map(x => x[1])].forEach(e => e.addEventListener("change", run));
  around.addEventListener("change", useAround); days.addEventListener("change", useAround);

  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Activity"), h("span", { class: "grow" }), exportBox,
      h("button", { onclick: () => openQuick("access") }, "＋ Vendor access ", kb("V")),
      h("button", { onclick: () => openQuick("issues") }, "＋ Issue ", kb("I")),
      h("button", { class: "primary", onclick: () => openQuick("changes") }, "＋ Log a change ", kb("C"))),
    h("div", { class: "typebar" }, h("span", { class: "muted" }, "Show:"),
      typeBoxes.map(([k, cb]) => h("label", { class: "chip" }, cb, KIND_PLURAL[k]))),
    h("div", { class: "filters" }, h("label", {}, "Search", q), h("label", {}, "Status", show), h("label", {}, "Location", locSel),
      h("label", {}, "Equipment", eqSel), h("label", {}, "Person", personSel), h("label", {}, "Vendor", vendorSel),
      h("label", {}, "From", from), h("label", {}, "To", to),
      h("label", { title: "Pick the day a problem started to see everything around it" }, "Problem started around", around), h("label", {}, "Window", days),
      h("button", { onclick: () => { filterState.activity = defaultActivity(); activityView(); } }, "Clear")),
    note, results);
  run();
}

// ---------------------------------------------------------------- dashboard (home)
const dash = { root: null, body: null, quick: null };
async function dashboardView({ focus = false } = {}) {
  const [d, recent] = await Promise.all([api("GET", "/api/dashboard"), api("GET", "/api/timeline?limit=12")]);
  const section = (title, rows, render, empty, more) => h("div", { class: "card" },
    h("div", { style: "display:flex;justify-content:space-between;align-items:baseline" }, h("h2", {}, `${title} (${rows.length})`), more),
    rows.length ? rows.map(render) : h("div", { class: "muted" }, empty));
  const issueItem = r => activatable(h("div", { class: "item" },
    h("div", {}, h("div", {}, r.title), h("div", { class: "muted" }, [r.location, r.equipment, r.vendor && "vendor: " + r.vendor, r.vendor_ticket && "#" + r.vendor_ticket].filter(Boolean).join(" · "))),
    h("div", { style: "text-align:right" }, statusBadge(r.status), h("div", { class: "muted" }, (r.status === "Waiting on Vendor" ? "waiting " + ageText(r.waiting_since) : "open " + ageText(r.opened_at))))),
    guard(() => openDetail("issues", r.id)));
  const stat = (n, label, preset) => activatable(h("div", { class: "stat link", title: "Show these in Activity" }, h("b", {}, n), label), () => goActivity(preset));
  const headline = r => r.kind === "changes" ? [r.equipment, versionText(r) && "  ", versionText(r) && h("span", { class: "ver" }, versionText(r))]
    : r.kind === "issues" ? r.title : `${r.vendor}: ${r.reason}`;
  const sessionItem = r => {
    const end = guard(async () => { await api("POST", `/api/access/${r.id}/end`); refreshView(); });
    const row = activatable(h("div", { class: "item" },
      h("div", {}, h("div", {}, `${r.vendor}${r.vendor_person ? " — " + r.vendor_person : ""}`), h("div", { class: "muted" }, `${r.method} · ${where(r)} · since ${fmt(r.start_at)}`)),
      h("button", { class: "small", onclick: e => { e.stopPropagation(); end(); } }, "End session ", kb("X"))), guard(() => openDetail("access", r.id)));
    row.addEventListener("keydown", e => { if (e.target === row && e.key.toLowerCase() === "x" && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); end(); } });
    return row;
  };
  const recentItem = r => activatable(h("div", { class: "item" },
    h("div", {}, h("div", {}, kindBadge(r), " ", headline(r)), h("div", { class: "muted" }, [where(r), who(r)].filter(Boolean).join(" · "))),
    h("div", { class: "muted nowrap" }, fmt(r.when))), guard(() => openDetail(r.kind, r.id)));

  // The quick-entry card is built once and kept, so a background refresh never wipes what you're typing.
  let rebuilt = false;
  if (!dash.root || !dash.root.isConnected) {
    dash.quick ||= quickCard({ initial: "changes", onSaved: () => dashboardView() });
    dash.body = h("div");
    dash.root = h("div", {}, h("div", { class: "bar" }, h("h1", {}, "Dashboard"), h("span", { class: "grow" }),
      h("button", { class: "small", onclick: showHelp }, "Keyboard shortcuts ", kb("?"))), dash.quick.el, dash.body);
    view.replaceChildren(dash.root); rebuilt = true;
  }
  dash.body.replaceChildren(
    h("div", { class: "stats" },
      stat(d.active.length + d.waiting.length, "Unresolved issues", { types: ["issues"], show: "__active" }),
      stat(d.waiting.length, "Waiting on vendor", { types: ["issues"], show: "Waiting on Vendor" }),
      stat(d.open_access.length, "Vendor sessions open", { types: ["access"], show: "__open" })),
    h("div", { class: "grid" },
      section("Waiting on vendor", d.waiting, issueItem, "Nothing waiting on a vendor."),
      section("Other active issues", d.active, issueItem, "No other active issues."),
      section("Vendor access in progress", d.open_access, sessionItem, "No open vendor sessions."),
      section("Recent activity", recent, recentItem, "Nothing logged yet.", h("a", { href: "#/activity", class: "muted" }, "See all activity →"))));
  if (focus || rebuilt) dash.quick.focus();
}

// ---------------------------------------------------------------- equipment
const compChips = comps => h("div", {}, comps.filter(c => c.sw).map(c => h("div", { class: "nowrap" }, `${c.label} `, h("span", { class: "ver" }, c.sw))));
const usageOf = async (what, name) => (await api("GET", `/api/usage/${what}/${encodeURIComponent(name)}`)).count;
const records = n => `${n} existing record${n === 1 ? "" : "s"}`;

async function equipmentView() {
  const { items, last_import } = await api("GET", "/api/equipment");
  const st = filterState.equipment ||= { q: "", show: "" };
  const results = h("div");
  const q = h("input", { type: "search", placeholder: "Search name, model, IP, serial…", value: st.q });
  const show = h("select", {}, [["", "All equipment"], ["differs", "Inventory ≠ last logged change"], ["logged", "Has logged changes"],
    ["unlogged", "Never logged"], ["removed", "Removed"]].map(([v, t]) => h("option", { value: v }, t)));
  show.value = st.show;
  const sel = new Set();                       // ids ticked for bulk edit (survives searching, cleared on save)
  let visible = [];
  const bar = h("div", { class: "selbar", hidden: true });
  const paintBar = () => {
    bar.hidden = !sel.size;
    const removed = show.value === "removed";
    bar.replaceChildren(h("b", {}, `${sel.size} selected`), h("button", { class: "small primary", onclick: bulkEdit }, "Set location / vendor ", kb("B")),
      h("button", { class: removed ? "small" : "small danger", onclick: bulkRemove }, (removed ? "Restore " : "Remove "), kb("R")),
      h("button", { class: "small", onclick: clearSel }, "Clear ", kb("Esc")), h("span", { class: "muted" }, "Space ticks a row · Ctrl+A ticks all shown"));
  };
  const mark = (tr, id) => { const on = sel.has(id); tr.classList.toggle("sel", on); tr.firstChild.firstChild.textContent = on ? "☑" : "☐"; };
  const toggle = (tr, id) => { sel.has(id) ? sel.delete(id) : sel.add(id); mark(tr, id); paintBar(); };
  const clearSel = () => { sel.clear(); results.querySelectorAll("tbody tr").forEach(tr => tr.classList.remove("sel")); results.querySelectorAll(".chk").forEach(c => (c.textContent = "☐")); paintBar(); return true; };
  const selectAll = () => {
    const ids = visible.filter(i => i.id).map(i => i.id), all = ids.every(id => sel.has(id));
    ids.forEach(id => (all ? sel.delete(id) : sel.add(id)));
    results.querySelectorAll("tbody tr").forEach((tr, n) => visible[n].id && mark(tr, visible[n].id)); paintBar();
  };
  const bulkEdit = () => {
    if (!sel.size) return;
    const vendor = widget("list:vendors", "vendor", ""), location = widget("list:locations", "location", "");
    const names = items.filter(i => sel.has(i.id)).map(i => i.name);
    const apply = h("button", { class: "primary" }, `Apply to ${sel.size} item${sel.size === 1 ? "" : "s"} `, kb("Enter"));
    apply.addEventListener("click", guard(async () => {
      const body = { ids: [...sel], action: "set", vendor: vendor.getValue(), location: location.getValue() };
      if (!body.vendor && !body.location) throw new Error("Fill in a location and/or a vendor");
      const r = await api("POST", "/api/equipment/bulk", body);
      dlg.close(); await loadMeta(); toast(`Updated ${r.updated} item${r.updated === 1 ? "" : "s"}`, true); equipmentView();
    }));
    showDialog(`Set location / vendor on ${sel.size} item${sel.size === 1 ? "" : "s"}`, [
      h("p", { class: "muted" }, "Leave a field blank to keep each item's current value."),
      h("div", { class: "form" }, h("label", {}, h("span", {}, "Location"), location), h("label", {}, h("span", {}, "Vendor"), vendor)),
      h("p", { class: "muted", style: "margin-top:12px" }, names.slice(0, 8).join(", ") + (names.length > 8 ? ` … and ${names.length - 8} more` : ""))],
      [h("button", { onclick: () => dlg.close() }, "Cancel"), apply], { submitOnEnter: true, focus: () => location.focusEl.focus() });
  };
  const bulkRemove = guard(async () => {
    if (!sel.size) return;
    const restore = show.value === "removed", n = sel.size;
    if (!confirm(`${restore ? "Restore" : "Remove"} ${n} item${n === 1 ? "" : "s"} ${restore ? "to" : "from"} the equipment list?`
      + (restore ? "" : "\n\nPast records that mention them are kept, and re-importing won't bring them back. Restore them from Show → Removed."))) return;
    await api("POST", "/api/equipment/bulk", { ids: [...sel], action: restore ? "restore" : "remove" });
    await loadMeta(); toast(`${restore ? "Restored" : "Removed"} ${n}`, true); equipmentView();
  });
  const render = () => {
    Object.assign(st, { q: q.value, show: show.value });
    const needle = q.value.trim().toLowerCase();
    const pool = items.filter(i => (show.value === "removed") === i.hidden);
    const rows = pool.filter(i =>
      (!needle || [i.name, i.model, i.ip, i.serial, i.vendor, i.location].some(x => (x || "").toLowerCase().includes(needle))) &&
      (!show.value || show.value === "removed" || (show.value === "differs" ? i.differs : show.value === "logged" ? i.change_count > 0 : i.change_count === 0)));
    visible = rows;
    results.replaceChildren(rows.length ? h("div", { class: "tablewrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["", "Equipment", "Location", "Vendor", "Model", "IP", "Serial", "Versions (inventory)", "Last logged change", ""].map(t => h("th", {}, t)))),
      h("tbody", {}, rows.map(i => h("tr", {},
        h("td", { class: "chkcell" }, h("span", { class: "chk", title: "Select for bulk edit (Space)" }, "☐")),
        h("td", {}, i.name, !i.id ? h("div", { class: "muted" }, "only in logged records") : i.source === "manual" ? h("div", { class: "muted" }, "added manually") : null),
        h("td", {}, i.location), h("td", {}, i.vendor), h("td", {}, i.model), h("td", { class: "ver" }, i.ip), h("td", { class: "ver" }, i.serial), h("td", {}, compChips(i.components)),
        h("td", {}, i.last_change ? [h("span", { class: "ver" }, `${i.last_change.from_version || "?"} → ${i.last_change.to_version || "?"}`),
          h("div", { class: "muted nowrap" }, `${fmt(i.last_change.when)} · ${i.last_change.engineer}`)] : h("span", { class: "muted" }, "—")),
        h("td", {}, i.differs && h("span", { class: "badge b-warn", title: "The last logged version isn't one the inventory reports. A change may be missing from the log." }, "⚠ check log")))))))
      : h("div", { class: "card empty" }, show.value === "removed" ? "No removed equipment." : items.length ? "No equipment matches."
        : "No equipment yet. Import a Cerebrum inventory file or add equipment by hand."));
    results.querySelectorAll("tbody tr").forEach((tr, n) => {
      const it = rows[n];
      activatable(tr, () => equipmentDetail(it));
      if (!it.id) return;
      mark(tr, it.id);
      tr.querySelector(".chk").addEventListener("click", e => { e.stopPropagation(); toggle(tr, it.id); });
      tr.addEventListener("keydown", e => {            // Space ticks the row instead of opening it
        if (e.target === tr && e.key === " ") { e.preventDefault(); e.stopImmediatePropagation(); toggle(tr, it.id); }
      }, true);
    });
    paintBar();
  };
  q.addEventListener("input", render); show.addEventListener("change", render);

  const file = h("input", { type: "file", accept: ".xml,text/xml", hidden: true });
  file.addEventListener("change", guard(async () => {
    const f = file.files[0]; if (!f) return;
    const res = await fetch("/api/inventory/import", { method: "POST", body: await f.arrayBuffer() });
    const data = await res.json(); file.value = "";
    if (!res.ok) throw new Error(data.error || "Import failed");
    await loadMeta(); importSummary(data); equipmentView();
  }));
  const stamp = last_import ? `Inventory last imported ${fmt(last_import.at)} (file generated ${last_import.file_time}).` : "No inventory imported yet.";
  pageKeys.n = () => equipmentForm(null, null, equipmentView);
  pageKeys.b = () => (sel.size ? bulkEdit() : toast("Tick some rows first (Space), or Ctrl+A for all shown"));
  pageKeys.r = () => sel.size && bulkRemove();
  pageKeys["ctrl+a"] = selectAll;
  pageKeys.escape = () => sel.size > 0 && clearSel();
  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Equipment"), h("span", { class: "muted" }, stamp), h("span", { class: "grow" }),
      h("button", { onclick: () => file.click() }, "⬆ Import Cerebrum inventory…"), file,
      h("button", { class: "primary", onclick: () => equipmentForm(null, null, equipmentView) }, "＋ Add equipment ", kb("N"))),
    h("div", { class: "filters" }, h("label", {}, "Search", q), h("label", {}, "Show", show)),
    bar, results);
  render();
}

function importSummary(r) {
  const vc = r.version_changes;
  showDialog("Inventory imported", [
    h("p", {}, `${r.devices} devices: ${r.added} added, ${r.updated} updated, ${r.unchanged} unchanged.`
      + (r.skipped_removed ? ` ${r.skipped_removed} skipped because you removed them.` : "")),
    vc.length ? [h("h2", {}, `Versions that changed since the last import (${vc.length})`),
      h("p", { class: "muted" }, "If these weren't logged yet, log them now while you remember who did it."),
      h("table", {}, h("tbody", {}, vc.map(c => h("tr", {}, h("td", {}, c.name), h("td", {}, c.component),
        h("td", { class: "ver" }, `${c.from} → ${c.to}`),
        h("td", {}, h("button", { class: "small", onclick: () => openQuick("changes",
          { equipment: c.name, from_version: c.from, to_version: c.to }) }, "Log change"))))))]
      : h("p", { class: "muted" }, "No version changes compared with the previous import."),
  ], [h("button", { class: "primary", onclick: () => dlg.close() }, "Done")]);
}

/** Add (item = null) or edit equipment. Renaming can also rewrite existing records. */
async function equipmentForm(item, prefill, after) {
  const editing = !!(item && item.id), manual = !editing || item.source === "manual";
  const base = item || prefill || {};
  const swNow = ((base.components || []).find(c => c.sw) || {}).sw || "";
  const f = { name: h("input", { value: base.name || "" }), model: h("input", { value: base.model || "" }),
    ip: h("input", { value: base.ip || "" }), serial: h("input", { value: base.serial || "" }), sw: h("input", { value: manual ? swNow : "" }),
    // pick from the lists or choose "＋ Add new…"; a new name joins the Location / Vendor list on save
    vendor: widget("list:vendors", "vendor", base.vendor, {}), location: widget("list:locations", "location", base.location, {}) };
  const used = editing ? await usageOf("equipment", item.name) : 0;
  const upd = h("input", { type: "checkbox" }); upd.checked = true;
  const updRow = h("label", { class: "full", style: "flex-direction:row;align-items:center;gap:8px", hidden: true }, upd,
    `Also rename it in the ${records(used)} using this name (each gets a line in its edit history)`);
  f.name.addEventListener("input", () => { updRow.hidden = !(used > 0 && f.name.value.trim() && f.name.value.trim() !== item.name); });
  const field = (label, el, o = {}) => h("label", { class: o.full ? "full" : "" }, h("span", { class: o.req ? "req" : "" }, label), el);
  const save = h("button", { class: "primary" }, editing ? "Save changes" : "Add equipment");
  save.addEventListener("click", guard(async () => {
    if (!f.name.value.trim()) throw new Error('"Name" is required');
    const body = { name: f.name.value, model: f.model.value, ip: f.ip.value, serial: f.serial.value, sw_version: f.sw.value,
      vendor: f.vendor.getValue(), location: f.location.getValue(), update_records: !updRow.hidden && upd.checked };
    const res = editing ? await api("PUT", `/api/equipment/${item.id}`, body) : await api("POST", "/api/equipment", body);
    dlg.close(); await loadMeta();
    toast(res.records_updated ? `Saved. ${records(res.records_updated)} renamed.` : "Saved", true); after && after();
  }));
  showDialog(editing ? `Edit ${item.name}` : "Add equipment", [
    h("div", { class: "form" }, field("Name", f.name, { req: 1, full: 1 }), field("Vendor", f.vendor), field("Location", f.location),
      field("Model", f.model), field("IP address", f.ip), field("Serial number", f.serial),
      manual ? field("Software version (optional)", f.sw) : h("div", { class: "muted" }, "Versions come from the inventory import."), updRow),
    editing && item.source !== "manual" && h("p", { class: "muted" }, "Edits here are kept when you re-import the inventory; only the version numbers refresh."),
  ], [h("button", { onclick: () => dlg.close() }, "Cancel"), save], { submitOnEnter: true });
}

async function removeEquipment(i) {
  const n = await usageOf("equipment", i.name);
  if (!confirm(`Remove "${i.name}" from the equipment list?\n\n${records(n)} mention it and will be kept as they are. `
    + `Re-importing the inventory will not bring it back; you can restore it from Show → Removed.`)) return;
  await api("DELETE", `/api/equipment/${i.id}`); dlg.close(); await loadMeta(); toast("Removed", true); equipmentView();
}

async function equipmentDetail(i) {
  const changes = await api("GET", `/api/changes?${qs({ equipment: i.name })}`);
  const spacer = h("span", { style: "flex:1" });
  const logChange = () => openQuick("changes", { equipment: i.name });
  const restore = guard(async () => { await api("POST", `/api/equipment/${i.id}/restore`); dlg.close(); await loadMeta(); equipmentView(); });
  const edit = guard(() => equipmentForm(i, null, equipmentView));
  const remove = guard(() => removeEquipment(i));
  const addToList = guard(() => equipmentForm(null, { name: i.name }, equipmentView));
  const foot = i.id
    ? [i.hidden ? h("button", { onclick: restore }, "Restore ", kb("R")) : h("button", { class: "danger", onclick: remove }, "Remove ", kb("R")),
      spacer, h("button", { onclick: edit }, "Edit ", kb("E")),
      !i.hidden && h("button", { class: "primary", onclick: logChange }, "＋ Log a change ", kb("C"))]
    : [h("button", { onclick: addToList }, "Add to equipment list ", kb("E")), spacer,
      h("button", { class: "primary", onclick: logChange }, "＋ Log a change ", kb("C"))];
  const keys = i.id ? { e: edit, r: i.hidden ? restore : remove, c: i.hidden ? undefined : logChange } : { e: addToList, c: logChange };
  showDialog(i.name + (i.hidden ? " (removed)" : ""), [
    h("dl", {}, [["Location", i.location], ["Vendor", i.vendor], ["Model", i.model], ["IP address", i.ip], ["Serial", i.serial]].filter(x => x[1]).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
    i.components.length ? [h("h2", {}, i.source === "manual" ? "Version" : "Versions reported by inventory"), h("dl", {}, i.components.flatMap(c => [
      h("dt", {}, c.label), h("dd", {}, h("span", { class: "ver" }, `SW ${c.sw || "—"}`), c.hw ? h("span", { class: "muted" }, `  ·  HW ${c.hw}`) : "")]))] : null,
    h("h2", {}, `Logged changes (${changes.length})`),
    changes.length ? table("changes", changes, COLS.changes.slice(0, 7).filter(c => c[0] !== "Equipment" && c[0] !== "Location"))
      : h("p", { class: "muted" }, "Nothing logged for this equipment yet."),
  ], foot, { focus: "none", keys });
}

// ---------------------------------------------------------------- pick-lists (locations / engineers / vendors)
async function renameListItem(kind, name) {
  const n = await usageOf(kind, name);
  const input = h("input", { value: name, style: "width:100%" });
  const upd = h("input", { type: "checkbox" }); upd.checked = true;
  const save = h("button", { class: "primary" }, "Rename");
  save.addEventListener("click", guard(async () => {
    if (!input.value.trim()) throw new Error("Name can't be empty");
    const res = await api("PUT", `/api/lists/${kind}/${encodeURIComponent(name)}`, { name: input.value, update_records: upd.checked });
    dlg.close(); await loadMeta(); toast(res.records_updated ? `Renamed. ${records(res.records_updated)} updated.` : "Renamed", true); settingsView();
  }));
  showDialog(`Rename “${name}”`, [
    h("p", {}, input),
    n > 0 ? h("label", { style: "display:flex;gap:8px;align-items:center" }, upd,
      `Also rename it in the ${records(n)} using it (each gets a line in its edit history)`)
      : h("p", { class: "muted" }, "No existing records use this name."),
    n > 0 && h("p", { class: "muted" }, "Untick to change only the pick-list: old records keep the old spelling. Notes keep the name they were written under."),
  ], [h("button", { onclick: () => dlg.close() }, "Cancel"), save], { submitOnEnter: true });
  input.focus(); input.select();
}

async function settingsView() {
  const section = (kind, title, hint) => {
    const input = h("input", { placeholder: "Add new…" });
    const chips = h("div", { class: "chips" }, META.lists[kind].map(n => h("span", { class: "chip" }, n,
      h("button", { title: "Rename", onclick: guard(() => renameListItem(kind, n)) }, "✎"),
      h("button", { title: "Remove from pick-list", onclick: guard(async () => {
        const c = await usageOf(kind, n);
        if (!confirm(`Remove “${n}” from the pick-list?\n\n${c ? records(c) + " use it and keep the name as written." : "No records use it."}`)) return;
        await api("DELETE", `/api/lists/${kind}/${encodeURIComponent(n)}`); await loadMeta(); settingsView();
      }) }, "✕"))));
    const add = guard(async () => {
      if (!input.value.trim()) return;
      await api("POST", `/api/lists/${kind}`, { name: input.value }); await loadMeta(); settingsView();
    });
    input.addEventListener("keydown", e => e.key === "Enter" && add());
    return h("div", { class: "card" }, h("h2", {}, title), h("div", { class: "muted" }, hint), chips,
      h("div", { class: "combo", style: "max-width:380px" }, input, h("button", { onclick: add, style: "flex:0" }, "Add")));
  };
  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Pick-lists"), h("span", { class: "muted" }, "Equipment is managed on the Equipment page.")),
    h("div", { class: "grid" },
      section("locations", "Locations", "Shown in every Location drop-down. New names typed on a form are added automatically."),
      section("engineers", "Engineers", "Used for Engineer / Owner / Authorized-by."),
      section("vendors", "Vendors", "Used for Vendor on issues and vendor access.")));
}

// ---------------------------------------------------------------- router
async function refreshView() { await route(); }
async function route() {
  const r = (location.hash.replace(/^#\/?/, "") || "").split("?")[0];
  // Old per-type tabs now live inside Activity; keep their bookmarks working.
  if (ALL_KINDS.includes(r) || r === "timeline") {
    filterState.activity = { ...defaultActivity(), types: ALL_KINDS.includes(r) ? [r] : [...ALL_KINDS] };
    location.replace("#/activity"); return;
  }
  current = r; pageKeys = {};
  document.querySelectorAll("#nav a").forEach(a => a.classList.toggle("on", a.dataset.r === r));
  try {
    if (!META) await loadMeta();
    if (r === "") await dashboardView({ focus: true });
    else if (r === "activity") await activityView();
    else if (r === "equipment") await equipmentView();
    else if (r === "settings") await settingsView();
    else view.replaceChildren(h("div", { class: "empty" }, "Page not found."));
  } catch (e) { toast(e.message); }
}
window.addEventListener("hashchange", route);
route();
// Keep ages / open sessions fresh on the dashboard without disturbing forms.
setInterval(() => { if (current === "" && !dlg.open) dashboardView({ focus: false }).catch(() => {}); }, 60000);
