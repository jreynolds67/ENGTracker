/* ENG Tracker front end. No dependencies; every string is inserted as text (never innerHTML). */
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const view = $("#view"), dlg = $("#dlg");
let META = null;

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

async function loadMeta() { META = await api("GET", "/api/meta"); }

// ---------------------------------------------------------------- record type definitions
// f: [key, label, type, opts]. types: text, dt, list(location|engineer|vendor), select, area, equip, issue
const DEFS = {
  changes: {
    title: "Change", plural: "Changes",
    fields: () => [
      ["occurred_at", "When it happened", "dt", { req: 1, def: META.now }],
      ["location", "Location", "list:locations", { req: 1 }],
      ["equipment", "Equipment", "equip", { req: 1 }],
      ["change_type", "Type of change", "select", { opts: META.change_types }],
      ["from_version", "Version from", "text"],
      ["to_version", "Version to", "text"],
      ["engineer", "Engineer", "list:engineers", { req: 1, def: lastEngineer() }],
      ["ticket", "Ticket / reference", "text"],
      ["summary", "What was done", "text", { full: 1 }],
    ],
  },
  issues: {
    title: "Issue", plural: "Issues",
    fields: () => [
      ["title", "Issue", "text", { req: 1, full: 1 }],
      ["status", "Status", "select", { req: 1, opts: META.issue_statuses, def: "Open" }],
      ["opened_at", "Opened", "dt", { req: 1, def: META.now }],
      ["location", "Location", "list:locations"],
      ["equipment", "Equipment", "equip"],
      ["owner", "Owner (engineer)", "list:engineers", { def: lastEngineer() }],
      ["vendor", "Vendor", "list:vendors"],
      ["vendor_ticket", "Vendor ticket / case #", "text"],
      ["waiting_since", "Waiting on vendor since", "dt", { showIf: v => v.status === "Waiting on Vendor" }],
      ["description", "Description", "area", { full: 1 }],
    ],
  },
  access: {
    title: "Vendor access", plural: "Vendor Access",
    fields: () => [
      ["vendor", "Vendor", "list:vendors", { req: 1 }],
      ["vendor_person", "Vendor technician", "text"],
      ["method", "Access method", "select", { req: 1, opts: META.access_methods }],
      ["authorized_by", "Authorized / supervised by", "list:engineers", { req: 1, def: lastEngineer() }],
      ["start_at", "Start", "dt", { req: 1, def: META.now }],
      ["end_at", "End (leave blank if still in progress)", "dt"],
      ["location", "Location", "list:locations"],
      ["equipment", "System / equipment accessed", "equip"],
      ["reason", "Reason / work performed", "area", { req: 1, full: 1 }],
      ["ticket", "Vendor ticket / case #", "text"],
      ["issue_id", "Related issue", "issue"],
    ],
  },
};

// ---------------------------------------------------------------- form widgets
function widget(type, key, val, opts, ctx) {
  if (type.startsWith("list:")) {
    const names = META.lists[type.slice(5)];
    const sel = h("select", { name: key }, h("option", { value: "" }, "— select —"),
      names.map(n => h("option", { value: n }, n)), h("option", { value: "__new" }, "＋ Add new…"));
    const txt = h("input", { placeholder: "Type new name", hidden: true });
    const combo = h("div", { class: "combo" }, sel, txt);
    if (val && !names.includes(val)) sel.insertBefore(h("option", { value: val }, val), sel.lastChild);
    sel.value = val || "";
    sel.addEventListener("change", () => {
      txt.hidden = sel.value !== "__new";
      if (!txt.hidden) txt.focus();
    });
    combo.getValue = () => (sel.value === "__new" ? txt.value.trim() : sel.value);
    combo.setValue = v => {
      if (v && ![...sel.options].some(o => o.value === v)) sel.insertBefore(h("option", { value: v }, v), sel.lastChild);
      sel.value = v || ""; txt.hidden = true;
    };
    combo.onChange = fn => { sel.addEventListener("change", fn); };
    return combo;
  }
  if (type === "equip") {
    const id = "eq-list";
    if (!$("#" + id)) document.body.append(h("datalist", { id }, META.equipment.map(e => h("option", { value: e }))));
    const i = h("input", { list: id, value: val || "", placeholder: "Pick or type new" });
    i.getValue = () => i.value.trim(); return i;
  }
  if (type === "select") {
    const s = h("select", {}, !opts.req && h("option", { value: "" }, "—"), opts.opts.map(o => h("option", { value: o }, o)));
    s.value = val || ""; s.getValue = () => s.value; s.onChange = fn => s.addEventListener("change", fn); return s;
  }
  if (type === "issue") {
    const s = h("select", {}, h("option", { value: "" }, "— none —"));
    api("GET", "/api/issues").then(rows => {
      rows.forEach(r => s.append(h("option", { value: r.id }, `#${r.id} ${r.title} (${r.status})`)));
      s.value = val || "";
    });
    s.getValue = () => s.value; return s;
  }
  if (type === "area") {
    const t = h("textarea", { rows: 3 }); t.value = val || ""; t.getValue = () => t.value.trim(); return t;
  }
  const i = h("input", { type: type === "dt" ? "datetime-local" : "text", value: val || "" });
  i.getValue = () => i.value.trim(); return i;
}

function openForm(kind, rec, onDone, prefill = {}) {
  const def = DEFS[kind], editing = !!rec;
  const inputs = {}, labels = {};
  const form = h("div", { class: "form" });
  const values = () => Object.fromEntries(Object.entries(inputs).map(([k, w]) => [k, w.getValue()]));
  const refresh = () => {
    const v = values();
    for (const f of def.fields()) if (f[3] && f[3].showIf) labels[f[0]].hidden = !f[3].showIf(v);
  };
  for (const [key, label, type, o = {}] of def.fields()) {
    const init = editing ? rec[key] : (key in prefill ? prefill[key] : o.def);
    const w = widget(type, key, init, o, {});
    inputs[key] = w;
    labels[key] = h("label", { class: o.full ? "full" : "" }, h("span", { class: o.req ? "req" : "" }, label), w);
    form.append(labels[key]);
    if (w.onChange) w.onChange(refresh);
  }
  if (kind === "changes") attachVersionHints(inputs, labels);
  attachEquipmentDefaults(inputs, !editing);
  if (!editing) {
    inputs.note = widget("area", "note", "", {});
    form.append(h("label", { class: "full" }, h("span", {}, "Notes (optional — more can be added any time)"), inputs.note));
  }
  refresh();
  const save = h("button", { class: "primary" }, editing ? "Save changes" : "Save");
  save.addEventListener("click", guard(async () => {
    const v = values();
    for (const f of def.fields()) if (f[3] && f[3].req && !v[f[0]]) throw new Error(`"${f[1]}" is required`);
    if (v.engineer) localStorage.setItem("eng", v.engineer);
    else if (v.owner) localStorage.setItem("eng", v.owner);
    else if (v.authorized_by) localStorage.setItem("eng", v.authorized_by);
    if (editing) await api("PUT", `/api/${kind}/${rec.id}`, v); else await api("POST", `/api/${kind}`, v);
    dlg.close(); await loadMeta(); toast("Saved", true); onDone && onDone();
  }));
  showDialog((editing ? "Edit " : "New ") + def.title.toLowerCase(), form, [h("button", { onclick: () => dlg.close() }, "Cancel"), save]);
}

// Case-insensitive lookup into the imported inventory for a typed/picked equipment name.
function equipInfo(name) {
  const n = (name || "").trim().toLowerCase();
  const key = Object.keys(META.equipment_info || {}).find(k => k.toLowerCase() === n);
  return key ? META.equipment_info[key] : null;
}

// Picking equipment fills in that equipment's Location and Vendor (when the form has those fields and they're still empty).
function attachEquipmentDefaults(inputs, applyNow) {
  if (!inputs.equipment) return;
  const fill = () => {
    const info = equipInfo(inputs.equipment.getValue());
    if (!info) return;
    for (const f of ["location", "vendor"]) {
      if (info[f] && inputs[f] && inputs[f].setValue && !inputs[f].getValue()) inputs[f].setValue(info[f]);
    }
  };
  inputs.equipment.addEventListener("change", fill);
  inputs.equipment.addEventListener("input", fill);
  if (applyNow) fill();  // e.g. "Log a change" opened from an equipment page with the name pre-filled
}

// Under the Equipment field on a change form: the versions the inventory reports, click to fill "Version from".
function attachVersionHints(inputs, labels) {
  const hint = h("span", { class: "muted", style: "display:flex;gap:6px;flex-wrap:wrap;align-items:center" });
  labels.equipment.append(hint);
  const update = () => {
    const info = equipInfo(inputs.equipment.getValue());
    const comps = info ? info.components.filter(c => c.sw) : [];
    hint.replaceChildren(...(comps.length ? [h("span", {}, "Inventory shows:"), ...comps.map(c =>
      h("button", { type: "button", class: "small", title: "Use as “Version from”", onclick: e => { e.preventDefault(); inputs.from_version.value = c.sw; } },
        `${c.label} ${c.sw}`))] : []));
  };
  inputs.equipment.addEventListener("input", update);
  inputs.equipment.addEventListener("change", update);
  update();
}

function showDialog(title, body, foot) {
  dlg.replaceChildren(
    h("div", { class: "dhead" }, h("h2", { style: "margin:0" }, title), h("button", { class: "small", onclick: () => dlg.close() }, "✕")),
    h("div", { class: "dbody" }, body), foot && h("div", { class: "dfoot" }, foot));
  if (!dlg.open) dlg.showModal();
}
dlg.addEventListener("click", e => { if (e.target === dlg) dlg.close(); });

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
    rows.push(h("dt", {}, label.replace(" (leave blank if still in progress)", "")), h("dd", {}, v));
  }
  if (kind === "access" && r.start_at) rows.push(h("dt", {}, "Duration"), h("dd", {}, r.end_at ? durText(r.start_at, r.end_at) : "In progress"));

  const author = h("input", { placeholder: "Your name", value: lastEngineer(), list: "eng-list", style: "width:160px" });
  if (!$("#eng-list")) document.body.append(h("datalist", { id: "eng-list" }, META.lists.engineers.map(n => h("option", { value: n }))));
  const body = h("textarea", { rows: 2, placeholder: "Add a note…" });
  const add = h("button", { class: "primary" }, "Add note");
  add.addEventListener("click", guard(async () => {
    if (!body.value.trim()) return;
    if (author.value.trim()) localStorage.setItem("eng", author.value.trim());
    await api("POST", `/api/${kind}/${id}/notes`, { body: body.value, author: author.value });
    await loadMeta(); openDetail(kind, id); refreshView();
  }));

  const notes = r.notes.length ? r.notes.map(n => h("div", { class: "note" + (n.system ? " sys" : "") },
    h("div", { class: "meta" }, fmt(n.created_at), n.author ? " · " + n.author : ""), h("div", { class: "body" }, n.body)))
    : [h("p", { class: "muted" }, "No notes yet.")];

  const hist = r.history.map(x => h("div", {}, `${fmt(x.ts)} — ${x.action}` + (x.action === "update"
    ? ": " + Object.entries(x.data).map(([k, c]) => `${k}: "${c.from ?? ""}" → "${c.to ?? ""}"`).join("; ") : "")));

  const foot = [
    h("button", { class: "danger", onclick: guard(async () => {
      if (!confirm("Delete this record? It is hidden from the app but kept in the database audit history.")) return;
      await api("DELETE", `/api/${kind}/${id}`); dlg.close(); refreshView();
    }) }, "Delete"),
    h("span", { class: "grow", style: "flex:1" }),
    kind === "access" && !r.end_at && h("button", { onclick: guard(async () => { await api("POST", `/api/access/${id}/end`); openDetail(kind, id); refreshView(); }) }, "End session now"),
    h("button", { class: "primary", onclick: () => openForm(kind, r, () => { openDetail(kind, id); refreshView(); }) }, "Edit"),
  ];
  const title = kind === "changes" ? `Change #${id}: ${r.equipment}` : kind === "issues" ? `Issue #${id}` : `Vendor access #${id}: ${r.vendor}`;
  showDialog(title, [
    h("dl", {}, rows),
    h("h2", {}, "Notes"), notes,
    h("div", { style: "display:flex;gap:8px;align-items:start;margin:10px 0 16px" }, h("div", { style: "flex:1" }, body), h("div", { style: "display:flex;flex-direction:column;gap:6px" }, author, add)),
    h("details", {}, h("summary", { class: "muted" }, `Edit history (${r.history.length})`), h("div", { class: "hist" }, hist)),
  ], foot);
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
    h("tbody", {}, rows.map(r => h("tr", { onclick: guard(() => openDetail(r.kind || kind, r.id)) },
      cols.map(c => h("td", { class: c[2] || "" }, c[1](r))))))));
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
    results.replaceChildren(table(null, rows, ACTIVITY_COLS, "Nothing matches these filters."),
      rows.length >= 500 && h("p", { class: "muted" }, "Showing the newest 500. Narrow the dates or filters to see older items."));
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
      h("button", { onclick: () => openForm("access", null, refreshView) }, "＋ Vendor access"),
      h("button", { onclick: () => openForm("issues", null, refreshView) }, "＋ Issue"),
      h("button", { class: "primary", onclick: () => openForm("changes", null, refreshView) }, "＋ Log a change")),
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
async function dashboardView() {
  const [d, recent] = await Promise.all([api("GET", "/api/dashboard"), api("GET", "/api/timeline?limit=12")]);
  const section = (title, rows, render, empty, more) => h("div", { class: "card" },
    h("div", { style: "display:flex;justify-content:space-between;align-items:baseline" }, h("h2", {}, `${title} (${rows.length})`), more),
    rows.length ? rows.map(render) : h("div", { class: "muted" }, empty));
  const issueItem = r => h("div", { class: "item", onclick: guard(() => openDetail("issues", r.id)) },
    h("div", {}, h("div", {}, r.title), h("div", { class: "muted" }, [r.location, r.equipment, r.vendor && "vendor: " + r.vendor, r.vendor_ticket && "#" + r.vendor_ticket].filter(Boolean).join(" · "))),
    h("div", { style: "text-align:right" }, statusBadge(r.status), h("div", { class: "muted" }, (r.status === "Waiting on Vendor" ? "waiting " + ageText(r.waiting_since) : "open " + ageText(r.opened_at)))));
  const tile = (kind, title, desc) => h("button", { class: "tile", onclick: () => openForm(kind, null, refreshView) }, h("b", {}, title), h("span", {}, desc));
  const stat = (n, label, preset) => h("div", { class: "stat link", onclick: () => goActivity(preset), title: "Show these in Activity" }, h("b", {}, n), label);
  const headline = r => r.kind === "changes" ? [r.equipment, versionText(r) && "  ", versionText(r) && h("span", { class: "ver" }, versionText(r))]
    : r.kind === "issues" ? r.title : `${r.vendor}: ${r.reason}`;
  const seeAll = h("a", { href: "#/activity", class: "muted" }, "See all activity →");

  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Dashboard")),
    h("div", { class: "tiles" },
      tile("changes", "＋ Log a change", "Software or firmware update, config or hardware change"),
      tile("issues", "＋ Report an issue", "Something broken, or being tracked / waiting on a vendor"),
      tile("access", "＋ Log vendor access", "Remote session or on-site vendor visit")),
    h("div", { class: "stats" },
      stat(d.active.length + d.waiting.length, "Unresolved issues", { types: ["issues"], show: "__active" }),
      stat(d.waiting.length, "Waiting on vendor", { types: ["issues"], show: "Waiting on Vendor" }),
      stat(d.open_access.length, "Vendor sessions open", { types: ["access"], show: "__open" })),
    h("div", { class: "grid" },
      section("Waiting on vendor", d.waiting, issueItem, "Nothing waiting on a vendor."),
      section("Other active issues", d.active, issueItem, "No other active issues."),
      section("Vendor access in progress", d.open_access, r => h("div", { class: "item", onclick: guard(() => openDetail("access", r.id)) },
        h("div", {}, h("div", {}, `${r.vendor}${r.vendor_person ? " — " + r.vendor_person : ""}`), h("div", { class: "muted" }, `${r.method} · ${where(r)} · since ${fmt(r.start_at)}`)),
        h("button", { class: "small", onclick: guard(async e => { e.stopPropagation(); await api("POST", `/api/access/${r.id}/end`); refreshView(); }) }, "End session")), "No open vendor sessions."),
      section("Recent activity", recent, r => h("div", { class: "item", onclick: guard(() => openDetail(r.kind, r.id)) },
        h("div", {}, h("div", {}, kindBadge(r), " ", headline(r)), h("div", { class: "muted" }, [where(r), who(r)].filter(Boolean).join(" · "))),
        h("div", { class: "muted nowrap" }, fmt(r.when))), "Nothing logged yet.", seeAll)));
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
  const render = () => {
    Object.assign(st, { q: q.value, show: show.value });
    const needle = q.value.trim().toLowerCase();
    const pool = items.filter(i => (show.value === "removed") === i.hidden);
    const rows = pool.filter(i =>
      (!needle || [i.name, i.model, i.ip, i.serial, i.vendor, i.location].some(x => (x || "").toLowerCase().includes(needle))) &&
      (!show.value || show.value === "removed" || (show.value === "differs" ? i.differs : show.value === "logged" ? i.change_count > 0 : i.change_count === 0)));
    results.replaceChildren(rows.length ? h("div", { class: "tablewrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Equipment", "Location", "Vendor", "Model", "IP", "Serial", "Versions (inventory)", "Last logged change", ""].map(t => h("th", {}, t)))),
      h("tbody", {}, rows.map(i => h("tr", { onclick: () => equipmentDetail(i) },
        h("td", {}, i.name, !i.id ? h("div", { class: "muted" }, "only in logged records") : i.source === "manual" ? h("div", { class: "muted" }, "added manually") : null),
        h("td", {}, i.location), h("td", {}, i.vendor), h("td", {}, i.model), h("td", { class: "ver" }, i.ip), h("td", { class: "ver" }, i.serial), h("td", {}, compChips(i.components)),
        h("td", {}, i.last_change ? [h("span", { class: "ver" }, `${i.last_change.from_version || "?"} → ${i.last_change.to_version || "?"}`),
          h("div", { class: "muted nowrap" }, `${fmt(i.last_change.when)} · ${i.last_change.engineer}`)] : h("span", { class: "muted" }, "—")),
        h("td", {}, i.differs && h("span", { class: "badge b-warn", title: "The last logged version isn't one the inventory reports. A change may be missing from the log." }, "⚠ check log")))))))
      : h("div", { class: "card empty" }, show.value === "removed" ? "No removed equipment." : items.length ? "No equipment matches."
        : "No equipment yet. Import a Cerebrum inventory file or add equipment by hand."));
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
  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Equipment"), h("span", { class: "muted" }, stamp), h("span", { class: "grow" }),
      h("button", { onclick: () => file.click() }, "⬆ Import Cerebrum inventory…"), file,
      h("button", { class: "primary", onclick: () => equipmentForm(null, null, equipmentView) }, "＋ Add equipment")),
    h("div", { class: "filters" }, h("label", {}, "Search", q), h("label", {}, "Show", show)),
    results);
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
        h("td", {}, h("button", { class: "small", onclick: () => openForm("changes", null, refreshView,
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
  ], [h("button", { onclick: () => dlg.close() }, "Cancel"), save]);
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
  const foot = i.id
    ? [i.hidden ? h("button", { onclick: guard(async () => { await api("POST", `/api/equipment/${i.id}/restore`); dlg.close(); await loadMeta(); equipmentView(); }) }, "Restore")
      : h("button", { class: "danger", onclick: guard(() => removeEquipment(i)) }, "Remove"),
      spacer, h("button", { onclick: guard(() => equipmentForm(i, null, equipmentView)) }, "Edit"),
      !i.hidden && h("button", { class: "primary", onclick: () => openForm("changes", null, refreshView, { equipment: i.name,
        location: i.location || "", from_version: (i.last_change && i.last_change.to_version) || "" }) }, "＋ Log a change")]
    : [h("button", { onclick: guard(() => equipmentForm(null, { name: i.name }, equipmentView)) }, "Add to equipment list"), spacer,
      h("button", { class: "primary", onclick: () => openForm("changes", null, refreshView, { equipment: i.name }) }, "＋ Log a change")];
  showDialog(i.name + (i.hidden ? " (removed)" : ""), [
    h("dl", {}, [["Location", i.location], ["Vendor", i.vendor], ["Model", i.model], ["IP address", i.ip], ["Serial", i.serial]].filter(x => x[1]).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
    i.components.length ? [h("h2", {}, i.source === "manual" ? "Version" : "Versions reported by inventory"), h("dl", {}, i.components.flatMap(c => [
      h("dt", {}, c.label), h("dd", {}, h("span", { class: "ver" }, `SW ${c.sw || "—"}`), c.hw ? h("span", { class: "muted" }, `  ·  HW ${c.hw}`) : "")]))] : null,
    h("h2", {}, `Logged changes (${changes.length})`),
    changes.length ? table("changes", changes, COLS.changes.slice(0, 7).filter(c => c[0] !== "Equipment" && c[0] !== "Location"))
      : h("p", { class: "muted" }, "Nothing logged for this equipment yet."),
  ], foot);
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
  ], [h("button", { onclick: () => dlg.close() }, "Cancel"), save]);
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
let current = "";
async function refreshView() { await route(); }
async function route() {
  const r = (location.hash.replace(/^#\/?/, "") || "").split("?")[0];
  // Old per-type tabs now live inside Activity; keep their bookmarks working.
  if (ALL_KINDS.includes(r) || r === "timeline") {
    filterState.activity = { ...defaultActivity(), types: ALL_KINDS.includes(r) ? [r] : [...ALL_KINDS] };
    location.replace("#/activity"); return;
  }
  current = r;
  document.querySelectorAll("#nav a").forEach(a => a.classList.toggle("on", a.dataset.r === r));
  try {
    if (!META) await loadMeta();
    if (r === "") await dashboardView();
    else if (r === "activity") await activityView();
    else if (r === "equipment") await equipmentView();
    else if (r === "settings") await settingsView();
    else view.replaceChildren(h("div", { class: "empty" }, "Page not found."));
  } catch (e) { toast(e.message); }
}
window.addEventListener("hashchange", route);
route();
// Keep ages / open sessions fresh on the dashboard without disturbing forms.
setInterval(() => { if (current === "" && !dlg.open) dashboardView().catch(() => {}); }, 60000);
