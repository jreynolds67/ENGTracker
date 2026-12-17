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

// ---------------------------------------------------------------- list views
const COLS = {
  changes: [
    ["When", r => fmt(r.occurred_at), "nowrap"], ["Location", r => r.location], ["Equipment", r => r.equipment],
    ["Version", r => (r.from_version || r.to_version) ? h("span", { class: "ver" }, `${r.from_version || "?"} → ${r.to_version || "?"}`) : ""],
    ["Type", r => r.change_type], ["Engineer", r => r.engineer], ["Summary", r => r.summary], ["📝", r => r.note_count || ""],
  ],
  issues: [
    ["Opened", r => fmt(r.opened_at), "nowrap"], ["Status", r => statusBadge(r.status)], ["Issue", r => r.title],
    ["Where", r => [r.location, r.equipment].filter(Boolean).join(" · ")], ["Owner", r => r.owner],
    ["Vendor", r => [r.vendor, r.vendor_ticket && "#" + r.vendor_ticket].filter(Boolean).join(" ")],
    ["Age", r => r.status === "Resolved" ? durText(r.opened_at, r.resolved_at) : ageText(r.opened_at)], ["📝", r => r.note_count || ""],
  ],
  access: [
    ["Start", r => fmt(r.start_at), "nowrap"],
    ["End", r => r.end_at ? fmt(r.end_at) + " (" + durText(r.start_at, r.end_at) + ")" : h("span", { class: "badge b-warn live" }, "IN PROGRESS"), "nowrap"],
    ["Vendor", r => [r.vendor, r.vendor_person && "(" + r.vendor_person + ")"].filter(Boolean).join(" ")], ["Method", r => r.method],
    ["Where", r => [r.location, r.equipment].filter(Boolean).join(" · ")], ["Reason", r => r.reason], ["Authorized by", r => r.authorized_by],
    ["📝", r => r.note_count || ""],
  ],
};

function table(kind, rows, cols = COLS[kind]) {
  if (!rows.length) return h("div", { class: "card empty" }, "Nothing here yet.");
  return h("div", { class: "tablewrap" }, h("table", {},
    h("thead", {}, h("tr", {}, cols.map(c => h("th", {}, c[0])))),
    h("tbody", {}, rows.map(r => h("tr", { onclick: guard(() => openDetail(r.kind || kind, r.id)) },
      cols.map(c => h("td", { class: c[2] || "" }, c[1](r))))))));
}

const filterState = {};
function listView(kind) {
  const def = DEFS[kind];
  const st = filterState[kind] ||= {};
  const results = h("div");
  const mk = (label, name, el) => h("label", {}, label, el);
  const opts = (arr) => [h("option", { value: "" }, "All"), arr.map(x => h("option", { value: x }, x))];
  const ctl = {
    q: h("input", { type: "search", placeholder: "Search…", value: st.q || "" }),
    location: h("select", {}, opts(META.lists.locations)),
    equipment: h("select", {}, opts(META.equipment)),
    from: h("input", { type: "date", value: st.from || "" }), to: h("input", { type: "date", value: st.to || "" }),
  };
  if (kind === "issues") { ctl.status = h("select", {}, h("option", { value: "" }, "All"), h("option", { value: "__active" }, "Not resolved"), META.issue_statuses.map(x => h("option", { value: x }, x))); }
  if (kind === "access") { ctl.open = h("select", {}, h("option", { value: "" }, "All"), h("option", { value: "1" }, "In progress only")); }
  for (const k of Object.keys(ctl)) if (st[k] != null) ctl[k].value = st[k];
  const params = () => {
    const p = {};
    for (const k in ctl) p[k] = ctl[k].value;
    Object.assign(st, p);
    if (p.status === "__active") { p.status = ""; p.active = "1"; }
    return p;
  };
  const run = guard(async () => {
    const p = params();
    const rows = await api("GET", `/api/${kind}?${qs(p)}`);
    results.replaceChildren(table(kind, rows));
    exportLink.href = `/api/export/${kind}.csv?${qs(p)}`;
  });
  const exportLink = h("a", { class: "btn", href: "#" }, "⬇ Export CSV");
  let timer;
  for (const k in ctl) ctl[k].addEventListener(k === "q" ? "input" : "change", () => { clearTimeout(timer); timer = setTimeout(run, 200); });
  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, def.plural), h("span", { class: "grow" }), exportLink,
      h("button", { class: "primary", onclick: () => openForm(kind, null, refreshView) }, `＋ New ${def.title.toLowerCase()}`)),
    h("div", { class: "filters" }, mk("Search", "q", ctl.q), mk("Location", "", ctl.location), mk("Equipment", "", ctl.equipment),
      ctl.status && mk("Status", "", ctl.status), ctl.open && mk("Show", "", ctl.open), mk("From", "", ctl.from), mk("To", "", ctl.to),
      h("button", { onclick: () => { for (const k in ctl) { ctl[k].value = ""; st[k] = ""; } run(); } }, "Clear")),
    results);
  run();
}

// ---------------------------------------------------------------- dashboard
async function dashboardView() {
  const d = await api("GET", "/api/dashboard");
  const section = (title, rows, render, empty) => h("div", { class: "card" }, h("h2", {}, `${title} (${rows.length})`),
    rows.length ? rows.map(render) : h("div", { class: "muted" }, empty));
  const issueItem = r => h("div", { class: "item", onclick: guard(() => openDetail("issues", r.id)) },
    h("div", {}, h("div", {}, r.title), h("div", { class: "muted" }, [r.location, r.equipment, r.vendor && "vendor: " + r.vendor, r.vendor_ticket && "#" + r.vendor_ticket].filter(Boolean).join(" · "))),
    h("div", { style: "text-align:right" }, statusBadge(r.status), h("div", { class: "muted" }, (r.status === "Waiting on Vendor" ? "waiting " + ageText(r.waiting_since) : "open " + ageText(r.opened_at)))));
  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Dashboard"), h("span", { class: "grow" }),
      h("button", { onclick: () => openForm("access", null, refreshView) }, "＋ Vendor access"),
      h("button", { onclick: () => openForm("issues", null, refreshView) }, "＋ Issue"),
      h("button", { class: "primary", onclick: () => openForm("changes", null, refreshView) }, "＋ Log a change")),
    h("div", { class: "stats" },
      h("div", { class: "stat" }, h("b", {}, d.active.length), "Active issues"),
      h("div", { class: "stat" }, h("b", {}, d.waiting.length), "Waiting on vendor"),
      h("div", { class: "stat" }, h("b", {}, d.open_access.length), "Vendor sessions open")),
    h("div", { class: "grid" },
      section("Waiting on vendor", d.waiting, issueItem, "Nothing waiting on a vendor."),
      section("Active issues", d.active, issueItem, "No active issues."),
      section("Vendor access in progress", d.open_access, r => h("div", { class: "item", onclick: guard(() => openDetail("access", r.id)) },
        h("div", {}, h("div", {}, `${r.vendor}${r.vendor_person ? " — " + r.vendor_person : ""}`), h("div", { class: "muted" }, `${r.method} · ${[r.location, r.equipment].filter(Boolean).join(" · ")} · since ${fmt(r.start_at)}`)),
        h("button", { class: "small", onclick: guard(async e => { e.stopPropagation(); await api("POST", `/api/access/${r.id}/end`); refreshView(); }) }, "End session")), "No open vendor sessions."),
      section("Recent changes", d.recent_changes, r => h("div", { class: "item", onclick: guard(() => openDetail("changes", r.id)) },
        h("div", {}, h("div", {}, `${r.equipment}  `, (r.from_version || r.to_version) && h("span", { class: "ver" }, `${r.from_version || "?"} → ${r.to_version || "?"}`)),
          h("div", { class: "muted" }, `${r.location} · ${r.engineer}`)), h("div", { class: "muted nowrap" }, fmt(r.occurred_at))), "No changes logged yet.")));
}

// ---------------------------------------------------------------- timeline
const KIND_BADGE = { changes: ["Change", "b-info"], issues: ["Issue", "b-bad"], access: ["Vendor", "b-warn"] };
async function timelineView() {
  const st = filterState.timeline ||= { around: "", days: "3", from: "", to: "" };
  if (!st.from && !st.to && !st.around) {
    const d = new Date(); d.setDate(d.getDate() - 14);
    st.from = d.toISOString().slice(0, 10);
  }
  const results = h("div");
  const around = h("input", { type: "date", value: st.around }), days = h("select", {}, ["1", "2", "3", "7", "14"].map(n => h("option", { value: n }, "± " + n + " day" + (n > 1 ? "s" : ""))));
  days.value = st.days;
  const from = h("input", { type: "date", value: st.from }), to = h("input", { type: "date", value: st.to });
  const loc = h("select", {}, h("option", { value: "" }, "All"), META.lists.locations.map(x => h("option", { value: x }, x)));
  const eq = h("select", {}, h("option", { value: "" }, "All"), META.equipment.map(x => h("option", { value: x }, x)));
  loc.value = st.location || ""; eq.value = st.equipment || "";
  const run = guard(async () => {
    Object.assign(st, { around: around.value, days: days.value, from: from.value, to: to.value, location: loc.value, equipment: eq.value });
    const rows = await api("GET", `/api/timeline?${qs({ from: from.value, to: to.value, location: loc.value, equipment: eq.value })}`);
    results.replaceChildren(table(null, rows, [
      ["When", r => fmt(r.when), "nowrap"], ["Type", r => h("span", { class: "badge " + KIND_BADGE[r.kind][1] }, KIND_BADGE[r.kind][0])],
      ["Where", r => [r.location, r.equipment].filter(Boolean).join(" · ")],
      ["What", r => r.kind === "changes" ? [r.change_type, (r.from_version || r.to_version) && `${r.from_version || "?"} → ${r.to_version || "?"}`, r.summary].filter(Boolean).join(" — ")
        : r.kind === "issues" ? `${r.title} [${r.status}]` : `${r.vendor}: ${r.reason}`],
      ["Who", r => r.engineer || r.owner || r.authorized_by],
    ]));
  });
  const useAround = () => {
    if (!around.value) return;
    const c = new Date(around.value + "T12:00"), n = +days.value;
    const f = new Date(c), t = new Date(c); f.setDate(c.getDate() - n); t.setDate(c.getDate() + n);
    from.value = f.toISOString().slice(0, 10); to.value = t.toISOString().slice(0, 10); run();
  };
  around.addEventListener("change", useAround); days.addEventListener("change", useAround);
  [from, to, loc, eq].forEach(e => e.addEventListener("change", run));
  view.replaceChildren(
    h("div", { class: "bar" }, h("h1", {}, "Timeline"), h("span", { class: "muted" }, "Everything that happened, across changes, issues and vendor access — find what changed around the day a problem started.")),
    h("div", { class: "filters" }, h("label", {}, "Problem started around", around), h("label", {}, "Window", days),
      h("label", {}, "From", from), h("label", {}, "To", to), h("label", {}, "Location", loc), h("label", {}, "Equipment", eq)),
    results);
  run();
}

// ---------------------------------------------------------------- equipment
const compChips = comps => h("div", {}, comps.filter(c => c.sw).map(c => h("div", { class: "nowrap" }, `${c.label} `, h("span", { class: "ver" }, c.sw))));

async function equipmentView() {
  const { items, last_import } = await api("GET", "/api/equipment");
  const st = filterState.equipment ||= { q: "", show: "" };
  const results = h("div");
  const q = h("input", { type: "search", placeholder: "Search name, model, IP, serial…", value: st.q });
  const show = h("select", {}, [["", "All equipment"], ["differs", "Inventory ≠ last logged change"], ["logged", "Has logged changes"], ["unlogged", "Never logged"]]
    .map(([v, t]) => h("option", { value: v }, t)));
  show.value = st.show;
  const render = () => {
    Object.assign(st, { q: q.value, show: show.value });
    const needle = q.value.trim().toLowerCase();
    const rows = items.filter(i =>
      (!needle || [i.name, i.model, i.ip, i.serial].some(x => (x || "").toLowerCase().includes(needle))) &&
      (!show.value || (show.value === "differs" ? i.differs : show.value === "logged" ? i.change_count > 0 : i.change_count === 0)));
    results.replaceChildren(rows.length ? h("div", { class: "tablewrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ["Equipment", "Model", "IP", "Serial", "Versions (inventory)", "Last logged change", ""].map(t => h("th", {}, t)))),
      h("tbody", {}, rows.map(i => h("tr", { onclick: () => equipmentDetail(i) },
        h("td", {}, i.name, !i.in_inventory && h("div", { class: "muted" }, "not in inventory")), h("td", {}, i.model), h("td", { class: "ver" }, i.ip),
        h("td", { class: "ver" }, i.serial), h("td", {}, compChips(i.components)),
        h("td", {}, i.last_change ? [h("span", { class: "ver" }, `${i.last_change.from_version || "?"} → ${i.last_change.to_version || "?"}`),
          h("div", { class: "muted nowrap" }, `${fmt(i.last_change.when)} · ${i.last_change.engineer}`)] : h("span", { class: "muted" }, "—")),
        h("td", {}, i.differs && h("span", { class: "badge b-warn", title: "The last logged version isn't one the inventory reports. A change may be missing from the log." }, "⚠ check log")))))))
      : h("div", { class: "card empty" }, items.length ? "No equipment matches." : "No equipment yet. Import a Cerebrum inventory file to pre-populate this list."));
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
      h("button", { onclick: () => file.click() }, "⬆ Import Cerebrum inventory…"), file),
    h("div", { class: "filters" }, h("label", {}, "Search", q), h("label", {}, "Show", show)),
    results);
  render();
}

function importSummary(r) {
  const vc = r.version_changes;
  showDialog("Inventory imported", [
    h("p", {}, `${r.devices} devices: ${r.added} added, ${r.updated} updated, ${r.unchanged} unchanged.`),
    vc.length ? [h("h2", {}, `Versions that changed since the last import (${vc.length})`),
      h("p", { class: "muted" }, "If these weren't logged yet, log them now while you remember who did it."),
      h("table", {}, h("tbody", {}, vc.map(c => h("tr", {}, h("td", {}, c.name), h("td", {}, c.component),
        h("td", { class: "ver" }, `${c.from} → ${c.to}`),
        h("td", {}, h("button", { class: "small", onclick: () => openForm("changes", null, refreshView,
          { equipment: c.name, from_version: c.from, to_version: c.to }) }, "Log change"))))))]
      : h("p", { class: "muted" }, "No version changes compared with the previous import."),
  ], [h("button", { class: "primary", onclick: () => dlg.close() }, "Done")]);
}

async function equipmentDetail(i) {
  const changes = await api("GET", `/api/changes?${qs({ equipment: i.name })}`);
  showDialog(i.name, [
    h("dl", {}, [["Model", i.model], ["IP address", i.ip], ["Serial", i.serial]].filter(x => x[1]).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])),
    i.components.length ? [h("h2", {}, "Versions reported by inventory"), h("dl", {}, i.components.flatMap(c => [
      h("dt", {}, c.label), h("dd", {}, h("span", { class: "ver" }, `SW ${c.sw || "—"}`), c.hw ? h("span", { class: "muted" }, `  ·  HW ${c.hw}`) : "")]))] : null,
    h("h2", {}, `Logged changes (${changes.length})`),
    changes.length ? table("changes", changes, COLS.changes.slice(0, 7).filter(c => c[0] !== "Equipment" && c[0] !== "Location"))
      : h("p", { class: "muted" }, "Nothing logged for this equipment yet."),
  ], [h("button", { class: "primary", onclick: () => openForm("changes", null, refreshView, { equipment: i.name,
    from_version: (i.last_change && i.last_change.to_version) || "" }) }, "＋ Log a change")]);
}

// ---------------------------------------------------------------- lists settings
async function settingsView() {
  const section = (kind, title, hint) => {
    const input = h("input", { placeholder: "Add new…" });
    const chips = h("div", { class: "chips" }, META.lists[kind].map(n => h("span", { class: "chip" }, n,
      h("button", { title: "Remove from pick-list (existing records are not changed)", onclick: guard(async () => {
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
    h("div", { class: "bar" }, h("h1", {}, "Pick-lists")),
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
  current = r;
  document.querySelectorAll("#nav a").forEach(a => a.classList.toggle("on", a.dataset.r === r));
  try {
    if (!META) await loadMeta();
    if (r === "") await dashboardView();
    else if (DEFS[r]) listView(r);
    else if (r === "timeline") await timelineView();
    else if (r === "equipment") await equipmentView();
    else if (r === "settings") await settingsView();
    else view.replaceChildren(h("div", { class: "empty" }, "Page not found."));
  } catch (e) { toast(e.message); }
}
window.addEventListener("hashchange", route);
route();
// Keep ages / open sessions fresh on the dashboard without disturbing forms.
setInterval(() => { if (current === "" && !dlg.open) dashboardView().catch(() => {}); }, 60000);
