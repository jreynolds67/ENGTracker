"""ENG Tracker - change / issue / vendor-access log for a broadcast facility.

Single-process Flask app backed by one SQLite file. Runs under waitress.
Everything is LAN-only: no external calls, no CDN assets.
"""
import csv
import io
import json
import os
import sqlite3
from datetime import datetime

from flask import Flask, Response, abort, g, jsonify, request, send_from_directory

DATA_DIR = os.environ.get("DATA_DIR", os.path.join(os.path.dirname(__file__), "..", "data"))
DB_PATH = os.path.join(DATA_DIR, "tracker.db")
SEED_PATH = os.path.join(DATA_DIR, "seed.json")
DEFAULT_SEED = {
    "locations": ["Master Control", "Machine Room", "Control Room 1", "Control Room 2", "Studio A", "Playout"],
    "engineers": [],
    "vendors": ["Grass Valley", "Cisco", "Riedel", "Adder", "Daktronics", "TSL"],
}

ISSUE_STATUSES = ["Open", "In Progress", "Waiting on Vendor", "Monitoring", "Resolved"]
CHANGE_TYPES = ["Software update", "Firmware update", "Configuration change", "Hardware change", "Install / decommission", "Other"]
ACCESS_METHODS = ["Remote session", "On-site visit", "Phone / screen-share only"]

# kind -> table, editable columns, required columns, text columns searched by ?q=, sort column
KINDS = {
    "changes": dict(
        table="changes",
        cols=["occurred_at", "location", "equipment", "change_type", "from_version", "to_version",
              "engineer", "summary", "ticket"],
        required=["occurred_at", "location", "equipment", "engineer"],
        search=["location", "equipment", "from_version", "to_version", "engineer", "summary", "ticket", "change_type"],
        when="occurred_at",
    ),
    "issues": dict(
        table="issues",
        cols=["title", "status", "location", "equipment", "owner", "opened_at", "resolved_at",
              "vendor", "vendor_ticket", "waiting_since", "description"],
        required=["title", "status", "opened_at"],
        search=["title", "location", "equipment", "owner", "vendor", "vendor_ticket", "description", "status"],
        when="opened_at",
    ),
    "access": dict(
        table="vendor_access",
        cols=["vendor", "vendor_person", "location", "equipment", "method", "start_at", "end_at",
              "reason", "authorized_by", "ticket", "issue_id"],
        required=["vendor", "method", "start_at", "reason", "authorized_by"],
        search=["vendor", "vendor_person", "location", "equipment", "reason", "authorized_by", "ticket", "method"],
        when="start_at",
    ),
}
LIST_KINDS = {"locations": "location", "engineers": "engineer", "vendors": "vendor"}
# The "who" column of each record type, for the combined Activity view's Person filter.
PERSON_COL = {"changes": "engineer", "issues": "owner", "access": "authorized_by"}
# Where each pick-list's names appear in records (used by rename, and to show usage counts).
EQUIPMENT_FIELDS = [("changes", "equipment"), ("issues", "equipment"), ("access", "equipment")]
LIST_RECORD_FIELDS = {
    "locations": [("changes", "location"), ("issues", "location"), ("access", "location")],
    "engineers": [("changes", "engineer"), ("issues", "owner"), ("access", "authorized_by")],
    "vendors": [("issues", "vendor"), ("access", "vendor")],
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS lists (
    kind TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY (kind, name));
CREATE TABLE IF NOT EXISTS changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL, location TEXT NOT NULL, equipment TEXT NOT NULL,
    change_type TEXT, from_version TEXT, to_version TEXT, engineer TEXT NOT NULL,
    summary TEXT, ticket TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL, status TEXT NOT NULL, location TEXT, equipment TEXT, owner TEXT,
    opened_at TEXT NOT NULL, resolved_at TEXT,
    vendor TEXT, vendor_ticket TEXT, waiting_since TEXT, description TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS vendor_access (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vendor TEXT NOT NULL, vendor_person TEXT, location TEXT, equipment TEXT,
    method TEXT NOT NULL, start_at TEXT NOT NULL, end_at TEXT,
    reason TEXT NOT NULL, authorized_by TEXT NOT NULL, ticket TEXT, issue_id INTEGER,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS equipment (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE, model TEXT, ip TEXT, serial TEXT, product_code TEXT,
    vendor TEXT, location TEXT,          -- user-managed; imports never touch them
    components TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'inventory',
    hidden INTEGER NOT NULL DEFAULT 0,   -- removed by a user; imports must not bring it back
    inv_key TEXT,                        -- the inventory's own device name, so renames survive re-import
    edited INTEGER NOT NULL DEFAULT 0,   -- hand-edited: imports refresh versions only
    updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_kind TEXT NOT NULL, parent_id INTEGER NOT NULL,
    author TEXT, body TEXT NOT NULL, system INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS notes_parent ON notes (parent_kind, parent_id);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL,
    kind TEXT NOT NULL, row_id INTEGER NOT NULL, action TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS audit_row ON audit (kind, row_id);
"""

app = Flask(__name__, static_folder="static", static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 20 * 1024 * 1024  # inventory exports are ~100 KB


def now():
    """Local time (container TZ), minute precision, matching <input type=datetime-local>."""
    return datetime.now().strftime("%Y-%m-%dT%H:%M")


def stamp():
    return datetime.now().strftime("%Y-%m-%dT%H:%M:%S")


def db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    conn = g.pop("db", None)
    if conn is not None:
        conn.close()


def init_db():
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.executescript(SCHEMA)
    # Databases created before equipment editing existed lack these columns.
    have = {r[1] for r in conn.execute("PRAGMA table_info(equipment)")}
    for col, ddl in (("hidden", "INTEGER NOT NULL DEFAULT 0"), ("inv_key", "TEXT"), ("edited", "INTEGER NOT NULL DEFAULT 0"),
                     ("vendor", "TEXT"), ("location", "TEXT")):
        if col not in have:
            conn.execute(f"ALTER TABLE equipment ADD COLUMN {col} {ddl}")
    conn.execute("UPDATE equipment SET inv_key = name WHERE inv_key IS NULL AND source = 'inventory'")
    if not conn.execute("SELECT 1 FROM meta WHERE k='seeded'").fetchone():
        seed = DEFAULT_SEED
        if os.path.exists(SEED_PATH):
            with open(SEED_PATH, encoding="utf-8") as fh:
                seed = {**DEFAULT_SEED, **json.load(fh)}
        for kind, names in seed.items():
            if kind in LIST_KINDS:
                for name in names:
                    conn.execute("INSERT OR IGNORE INTO lists (kind, name) VALUES (?, ?)", (kind, str(name).strip()))
        conn.execute("INSERT INTO meta (k, v) VALUES ('seeded', ?)", (stamp(),))
    conn.commit()
    conn.close()


def clean(v):
    if v is None:
        return None
    v = str(v).strip()
    return v or None


def audit(kind, row_id, action, data):
    db().execute("INSERT INTO audit (ts, kind, row_id, action, data) VALUES (?,?,?,?,?)",
                 (stamp(), kind, row_id, action, json.dumps(data)))


def add_note(kind, row_id, body, author=None, system=False):
    db().execute("INSERT INTO notes (parent_kind, parent_id, author, body, system, created_at) VALUES (?,?,?,?,?,?)",
                 (kind, row_id, author, body, 1 if system else 0, stamp()))


def remember_list_values(kind, values):
    """Anything typed into a location/engineer/vendor field joins the pick-lists."""
    mapping = {
        "location": "locations", "engineer": "engineers", "owner": "engineers",
        "authorized_by": "engineers", "vendor": "vendors",
    }
    for field, list_kind in mapping.items():
        val = clean(values.get(field))
        if val:
            db().execute("INSERT OR IGNORE INTO lists (kind, name) VALUES (?, ?)", (list_kind, val))


def apply_issue_rules(vals, old=None):
    """Keep status-dependent dates sensible without making the user fill them in."""
    status = vals.get("status")
    if status not in ISSUE_STATUSES:
        abort(400, f"status must be one of {ISSUE_STATUSES}")
    if status == "Resolved" and not vals.get("resolved_at"):
        vals["resolved_at"] = now()
    if status != "Resolved":
        vals["resolved_at"] = None
    if status == "Waiting on Vendor":
        # (re)start the clock when entering this status, unless the user typed their own date
        entering = old is None or old["status"] != "Waiting on Vendor"
        if not vals.get("waiting_since") or (entering and old is not None and vals["waiting_since"] == old["waiting_since"]):
            vals["waiting_since"] = now()
    else:
        vals["waiting_since"] = None  # the status-change note keeps the history


def row_dict(row):
    return {k: row[k] for k in row.keys()}


def build_where(kind, args):
    cfg = KINDS[kind]
    where, params = ["deleted = 0"], []
    q = clean(args.get("q"))
    if q:
        like = f"%{q}%"
        where.append("(" + " OR ".join(f"{c} LIKE ?" for c in cfg["search"]) + ")")
        params += [like] * len(cfg["search"])
    for field in ("location", "equipment", "engineer", "vendor", "status", "owner", "method"):
        val = clean(args.get(field))
        if val and field in cfg["cols"]:
            where.append(f"{field} = ? COLLATE NOCASE")
            params.append(val)
    person = clean(args.get("person"))
    if person:
        where.append(f"{PERSON_COL[kind]} = ? COLLATE NOCASE")
        params.append(person)
    frm, to = clean(args.get("from")), clean(args.get("to"))
    if frm:
        where.append(f"{cfg['when']} >= ?")
        params.append(frm)
    if to:
        where.append(f"{cfg['when']} <= ?")
        params.append(to + ("T23:59:59" if len(to) == 10 else ""))
    if kind == "issues" and args.get("active") == "1":
        where.append("status != 'Resolved'")
    if kind == "access" and args.get("open") == "1":
        where.append("end_at IS NULL")
    return " AND ".join(where), params


def fetch_list(kind, args, limit=None):
    cfg = KINDS[kind]
    where, params = build_where(kind, args)
    sql = f"SELECT * FROM {cfg['table']} WHERE {where} ORDER BY {cfg['when']} DESC, id DESC"
    if limit:
        sql += f" LIMIT {int(limit)}"
    rows = [row_dict(r) for r in db().execute(sql, params)]
    if rows:
        ids = [r["id"] for r in rows]
        marks = ",".join("?" * len(ids))
        counts = {r["parent_id"]: r["n"] for r in db().execute(
            f"SELECT parent_id, COUNT(*) n FROM notes WHERE parent_kind=? AND system=0 AND parent_id IN ({marks}) GROUP BY parent_id",
            [kind] + ids)}
        for r in rows:
            r["note_count"] = counts.get(r["id"], 0)
    return rows


# ---------------------------------------------------------------- pages / meta

@app.get("/")
def index():
    return send_from_directory(app.static_folder, "index.html")


@app.get("/healthz")
def healthz():
    db().execute("SELECT 1")
    return "ok"


@app.get("/api/meta")
def meta():
    d = db()
    lists = {k: [r["name"] for r in d.execute("SELECT name FROM lists WHERE kind=? ORDER BY name COLLATE NOCASE", (k,))]
             for k in LIST_KINDS}
    equipment = [r[0] for r in d.execute(
        """SELECT name FROM (
             SELECT name FROM equipment
             UNION SELECT equipment AS name FROM changes WHERE deleted=0
             UNION SELECT equipment AS name FROM issues WHERE deleted=0
             UNION SELECT equipment AS name FROM vendor_access WHERE deleted=0)
           WHERE name IS NOT NULL AND name != ''
             AND lower(name) NOT IN (SELECT lower(name) FROM equipment WHERE hidden=1)
           GROUP BY name COLLATE NOCASE ORDER BY name COLLATE NOCASE""")]
    # known component versions per device, used by the change form to suggest "version from"
    info = {r["name"]: {"model": r["model"], "vendor": r["vendor"], "location": r["location"],
                        "components": json.loads(r["components"])}
            for r in d.execute("SELECT name, model, vendor, location, components FROM equipment WHERE hidden=0")}
    # last logged "to" version per equipment: the quick-entry form starts "version from" at this
    last_versions = {r["equipment"]: r["to_version"] for r in d.execute(
        """SELECT c.equipment, c.to_version FROM changes c WHERE c.deleted=0 AND c.to_version IS NOT NULL AND c.id = (
             SELECT c2.id FROM changes c2 WHERE c2.deleted=0 AND c2.to_version IS NOT NULL
               AND c2.equipment = c.equipment COLLATE NOCASE ORDER BY c2.occurred_at DESC, c2.id DESC LIMIT 1)""")}
    # where each device was last logged: the quick-entry form defaults Location to this
    last_locations = {r["equipment"]: r["location"] for r in d.execute(
        """SELECT c.equipment, c.location FROM changes c WHERE c.deleted=0 AND c.id = (
             SELECT c2.id FROM changes c2 WHERE c2.deleted=0 AND c2.equipment = c.equipment COLLATE NOCASE
             ORDER BY c2.occurred_at DESC, c2.id DESC LIMIT 1)""")}
    return jsonify(lists=lists, equipment=equipment, equipment_info=info, last_versions=last_versions, last_locations=last_locations,
                   issue_statuses=ISSUE_STATUSES,
                   change_types=CHANGE_TYPES, access_methods=ACCESS_METHODS, now=now())


@app.post("/api/lists/<kind>")
def list_add(kind):
    if kind not in LIST_KINDS:
        abort(404)
    name = clean((request.get_json(silent=True) or {}).get("name"))
    if not name:
        abort(400, "name required")
    db().execute("INSERT OR IGNORE INTO lists (kind, name) VALUES (?, ?)", (kind, name))
    db().commit()
    return jsonify(ok=True)


@app.delete("/api/lists/<kind>/<path:name>")
def list_remove(kind, name):
    """Removes a name from the pick-list only; existing records keep their text."""
    if kind not in LIST_KINDS:
        abort(404)
    db().execute("DELETE FROM lists WHERE kind=? AND name=?", (kind, name))
    db().commit()
    return jsonify(ok=True)


def rename_value(old, new, fields):
    """Rewrite a name inside existing records, with an audit entry on each one. Returns how many changed."""
    count = 0
    for kind, col in fields:
        table = KINDS[kind]["table"]
        for r in db().execute(f"SELECT id FROM {table} WHERE deleted=0 AND {col} = ? COLLATE NOCASE", (old,)).fetchall():
            db().execute(f"UPDATE {table} SET {col}=?, updated_at=? WHERE id=?", (new, stamp(), r["id"]))
            audit(kind, r["id"], "update", {col: {"from": old, "to": new}})
            count += 1
    return count


def usage_count(fields, name):
    return sum(db().execute(f"SELECT COUNT(*) FROM {KINDS[k]['table']} WHERE deleted=0 AND {col} = ? COLLATE NOCASE",
                            (name,)).fetchone()[0] for k, col in fields)


@app.get("/api/usage/<what>/<path:name>")
def usage(what, name):
    """How many records use this location / engineer / vendor / equipment name (shown before rename/remove)."""
    fields = EQUIPMENT_FIELDS if what == "equipment" else LIST_RECORD_FIELDS.get(what)
    if fields is None:
        abort(404)
    return jsonify(count=usage_count(fields, name))


@app.put("/api/lists/<kind>/<path:name>")
def list_rename(kind, name):
    """Rename a pick-list entry. With update_records, existing records are rewritten too (audited)."""
    if kind not in LIST_KINDS:
        abort(404)
    data = request.get_json(silent=True) or {}
    new = clean(data.get("name"))
    if not new:
        abort(400, "name required")
    d = db()
    if not d.execute("SELECT 1 FROM lists WHERE kind=? AND name=?", (kind, name)).fetchone():
        abort(404)
    d.execute("DELETE FROM lists WHERE kind=? AND name=?", (kind, name))
    d.execute("INSERT OR IGNORE INTO lists (kind, name) VALUES (?, ?)", (kind, new))
    updated = rename_value(name, new, LIST_RECORD_FIELDS[kind]) if data.get("update_records") and new != name else 0
    if kind in ("locations", "vendors"):  # equipment's own vendor/location is current config, so it always follows
        col = LIST_KINDS[kind]
        d.execute(f"UPDATE equipment SET {col}=? WHERE {col} = ? COLLATE NOCASE", (new, name))
    d.commit()
    return jsonify(ok=True, records_updated=updated)


# ---------------------------------------------------------------- generic CRUD

def get_kind(kind):
    if kind not in KINDS:
        abort(404)
    return KINDS[kind]


def read_values(cfg, data):
    vals = {c: clean(data.get(c)) for c in cfg["cols"]}
    if "issue_id" in vals and vals["issue_id"] is not None:
        try:
            vals["issue_id"] = int(vals["issue_id"])
        except ValueError:
            abort(400, "issue_id must be a number")
    missing = [c for c in cfg["required"] if not vals.get(c)]
    if missing:
        abort(400, "Missing required field(s): " + ", ".join(missing))
    return vals


@app.get("/api/<kind>")
def list_records(kind):
    get_kind(kind)
    return jsonify(fetch_list(kind, request.args, request.args.get("limit")))


@app.post("/api/<kind>")
def create_record(kind):
    cfg = get_kind(kind)
    data = request.get_json(silent=True) or {}
    vals = read_values(cfg, data)
    if kind == "issues":
        apply_issue_rules(vals)
    if kind == "access" and vals.get("end_at") and vals["end_at"] < vals["start_at"]:
        abort(400, "End time is before start time")
    ts = stamp()
    cols = list(vals) + ["created_at", "updated_at"]
    cur = db().execute(
        f"INSERT INTO {cfg['table']} ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
        list(vals.values()) + [ts, ts])
    rid = cur.lastrowid
    remember_list_values(kind, vals)
    first_note = clean(data.get("note"))
    if first_note:
        add_note(kind, rid, first_note, author=vals.get("engineer") or vals.get("owner") or vals.get("authorized_by"))
    audit(kind, rid, "create", vals)
    db().commit()
    return jsonify(id=rid), 201


@app.get("/api/<kind>/<int:rid>")
def get_record(kind, rid):
    cfg = get_kind(kind)
    row = db().execute(f"SELECT * FROM {cfg['table']} WHERE id=? AND deleted=0", (rid,)).fetchone()
    if not row:
        abort(404)
    out = row_dict(row)
    out["notes"] = [row_dict(r) for r in db().execute(
        "SELECT * FROM notes WHERE parent_kind=? AND parent_id=? ORDER BY id", (kind, rid))]
    out["history"] = [{"ts": r["ts"], "action": r["action"], "data": json.loads(r["data"])} for r in db().execute(
        "SELECT * FROM audit WHERE kind=? AND row_id=? ORDER BY id", (kind, rid))]
    return jsonify(out)


@app.put("/api/<kind>/<int:rid>")
def update_record(kind, rid):
    cfg = get_kind(kind)
    old = db().execute(f"SELECT * FROM {cfg['table']} WHERE id=? AND deleted=0", (rid,)).fetchone()
    if not old:
        abort(404)
    vals = read_values(cfg, request.get_json(silent=True) or {})
    if kind == "issues":
        apply_issue_rules(vals, old)
        if old["status"] != vals["status"]:
            add_note(kind, rid, f"Status changed: {old['status']} → {vals['status']}", system=True)
    if kind == "access" and vals.get("end_at") and vals["end_at"] < vals["start_at"]:
        abort(400, "End time is before start time")
    changed = {k: {"from": old[k], "to": v} for k, v in vals.items() if old[k] != v}
    if changed:
        sets = ",".join(f"{c}=?" for c in vals) + ",updated_at=?"
        db().execute(f"UPDATE {cfg['table']} SET {sets} WHERE id=?", list(vals.values()) + [stamp(), rid])
        remember_list_values(kind, vals)
        audit(kind, rid, "update", changed)
    db().commit()
    return jsonify(ok=True)


@app.delete("/api/<kind>/<int:rid>")
def delete_record(kind, rid):
    """Soft delete: row stays in the database and the audit table keeps a full copy."""
    cfg = get_kind(kind)
    old = db().execute(f"SELECT * FROM {cfg['table']} WHERE id=? AND deleted=0", (rid,)).fetchone()
    if not old:
        abort(404)
    db().execute(f"UPDATE {cfg['table']} SET deleted=1, updated_at=? WHERE id=?", (stamp(), rid))
    audit(kind, rid, "delete", row_dict(old))
    db().commit()
    return jsonify(ok=True)


@app.post("/api/<kind>/<int:rid>/notes")
def create_note(kind, rid):
    cfg = get_kind(kind)
    if not db().execute(f"SELECT 1 FROM {cfg['table']} WHERE id=? AND deleted=0", (rid,)).fetchone():
        abort(404)
    data = request.get_json(silent=True) or {}
    body = clean(data.get("body"))
    if not body:
        abort(400, "note text required")
    author = clean(data.get("author"))
    if author:
        db().execute("INSERT OR IGNORE INTO lists (kind, name) VALUES ('engineers', ?)", (author,))
    add_note(kind, rid, body, author=author)
    db().commit()
    return jsonify(ok=True), 201


@app.post("/api/access/<int:rid>/end")
def end_access(rid):
    """One-click 'session finished' for an open vendor session."""
    row = db().execute("SELECT * FROM vendor_access WHERE id=? AND deleted=0", (rid,)).fetchone()
    if not row:
        abort(404)
    if row["end_at"]:
        return jsonify(ok=True)
    end = now()
    db().execute("UPDATE vendor_access SET end_at=?, updated_at=? WHERE id=?", (end, stamp(), rid))
    audit("access", rid, "update", {"end_at": {"from": None, "to": end}})
    db().commit()
    return jsonify(ok=True)


# ---------------------------------------------------------------- views

@app.get("/api/dashboard")
def dashboard():
    issues = fetch_list("issues", {"active": "1"})
    return jsonify(
        waiting=[i for i in issues if i["status"] == "Waiting on Vendor"],
        active=[i for i in issues if i["status"] != "Waiting on Vendor"],
        open_access=fetch_list("access", {"open": "1"}),
        recent_changes=fetch_list("changes", {}, limit=10),
    )


@app.get("/api/timeline")
def timeline():
    """The combined Activity feed: changes, issues and vendor access merged, newest first.

    `types` (comma list) picks record types. A filter that only makes sense for some types
    (status/active -> issues, open -> vendor sessions, vendor -> issues + vendor access)
    narrows the feed to those types rather than being silently ignored.
    """
    args = request.args
    asked = [t for t in (args.get("types") or "").split(",") if t in KINDS] or list(KINDS)
    allowed = set(KINDS)
    if clean(args.get("status")) or args.get("active") == "1":
        allowed &= {"issues"}
    if args.get("open") == "1":
        allowed &= {"access"}
    if clean(args.get("vendor")):
        allowed &= {"issues", "access"}
    try:
        limit = max(1, min(int(args.get("limit", 1000)), 5000))
    except ValueError:
        limit = 1000
    out = []
    for kind in asked:
        if kind not in allowed:
            continue
        for r in fetch_list(kind, args):
            r["kind"] = kind
            r["when"] = r[KINDS[kind]["when"]]
            out.append(r)
    out.sort(key=lambda r: (r["when"], r["id"]), reverse=True)
    return jsonify(out[:limit])


@app.get("/api/equipment")
def equipment_summary():
    """One row per piece of equipment: what the inventory says it runs, and what the change log says.

    `differs` is a hint that the two disagree (a possible unlogged change): the last logged
    `to_version` is not any of the versions the inventory reports for that device.
    """
    d = db()
    reg = {r["name"].lower(): row_dict(r) for r in d.execute("SELECT * FROM equipment")}
    latest = {r["equipment"].lower(): row_dict(r) for r in d.execute(
        """SELECT c.* FROM changes c WHERE c.deleted=0 AND c.id = (
             SELECT c2.id FROM changes c2 WHERE c2.deleted=0 AND c2.equipment = c.equipment COLLATE NOCASE
             ORDER BY c2.occurred_at DESC, c2.id DESC LIMIT 1)""")}
    counts = {r["e"].lower(): r["n"] for r in d.execute(
        "SELECT equipment e, COUNT(*) n FROM changes WHERE deleted=0 GROUP BY equipment COLLATE NOCASE")}
    out = []
    for key in sorted(set(reg) | set(latest)):
        r, c = reg.get(key), latest.get(key)
        comps = json.loads(r["components"]) if r else []
        inv_versions = {x["sw"] for x in comps if x.get("sw")}
        out.append({
            "id": r and r["id"], "hidden": bool(r and r["hidden"]), "source": r and r["source"],
            "name": r["name"] if r else c["equipment"],
            "model": r and r["model"], "ip": r and r["ip"], "serial": r and r["serial"],
            "vendor": r and r["vendor"], "location": r and r["location"],
            "components": comps, "in_inventory": bool(r),
            "last_change": c and {"id": c["id"], "when": c["occurred_at"], "from_version": c["from_version"],
                                  "to_version": c["to_version"], "engineer": c["engineer"], "location": c["location"]},
            "change_count": counts.get(key, 0),
            "differs": bool(c and c["to_version"] and inv_versions and c["to_version"] not in inv_versions),
        })
    imp = d.execute("SELECT v FROM meta WHERE k='inventory_import'").fetchone()
    return jsonify(items=out, last_import=json.loads(imp["v"]) if imp else None)


def read_equipment(data):
    name = clean(data.get("name"))
    if not name:
        abort(400, "name required")
    vals = {"name": name, "model": clean(data.get("model")), "ip": clean(data.get("ip")), "serial": clean(data.get("serial")),
            "vendor": clean(data.get("vendor")), "location": clean(data.get("location"))}
    return vals, clean(data.get("sw_version"))


def manual_components(sw):
    return json.dumps([{"slot": 0, "label": "Software", "type": None, "sw": sw, "hw": None}] if sw else [])


@app.post("/api/equipment")
def equipment_create():
    """Add equipment by hand (things the Cerebrum inventory doesn't know about)."""
    v, sw = read_equipment(request.get_json(silent=True) or {})
    try:
        cur = db().execute(
            "INSERT INTO equipment (name, model, ip, serial, vendor, location, components, source, edited, updated_at) VALUES (?,?,?,?,?,?,?,'manual',1,?)",
            (v["name"], v["model"], v["ip"], v["serial"], v["vendor"], v["location"], manual_components(sw), stamp()))
    except sqlite3.IntegrityError:
        abort(400, f'"{v["name"]}" already exists (it may be in the removed list)')
    remember_list_values("equipment", v)  # a new vendor/location joins the pick-lists
    db().commit()
    return jsonify(id=cur.lastrowid), 201


@app.put("/api/equipment/<int:eid>")
def equipment_update(eid):
    """Edit name / model / IP / serial. Renaming can also rewrite existing records (audited)."""
    d = db()
    row = d.execute("SELECT * FROM equipment WHERE id=?", (eid,)).fetchone()
    if not row:
        abort(404)
    data = request.get_json(silent=True) or {}
    v, sw = read_equipment(data)
    name = v["name"]
    comps = manual_components(sw) if row["source"] == "manual" else row["components"]
    try:
        d.execute("UPDATE equipment SET name=?, model=?, ip=?, serial=?, vendor=?, location=?, components=?, edited=1, updated_at=? WHERE id=?",
                  (name, v["model"], v["ip"], v["serial"], v["vendor"], v["location"], comps, stamp(), eid))
    except sqlite3.IntegrityError:
        abort(400, f'"{name}" already exists')
    remember_list_values("equipment", v)
    updated = 0
    if name != row["name"] and data.get("update_records"):
        updated = rename_value(row["name"], name, EQUIPMENT_FIELDS)
    d.commit()
    return jsonify(ok=True, records_updated=updated)


@app.post("/api/equipment/bulk")
def equipment_bulk():
    """Apply one change to many equipment rows: set vendor and/or location (a missing or blank field is left
    alone), or remove / restore them. Every row touched is written to the audit log."""
    d = db()
    data = request.get_json(silent=True) or {}
    ids = [int(i) for i in data.get("ids") or [] if str(i).isdigit()]
    if not ids:
        abort(400, "no equipment selected")
    action = data.get("action") or "set"
    if action not in ("set", "remove", "restore"):
        abort(400, "unknown action")
    changes = {f: clean(data.get(f)) for f in ("vendor", "location") if clean(data.get(f))}
    if action == "set" and not changes:
        abort(400, "give a vendor and/or location to apply")
    marks = ",".join("?" * len(ids))
    rows = d.execute(f"SELECT id, name FROM equipment WHERE id IN ({marks})", ids).fetchall()
    for r in rows:
        if action == "set":
            d.execute(f"UPDATE equipment SET {', '.join(f + '=?' for f in changes)}, edited=1, updated_at=? WHERE id=?",
                      [*changes.values(), stamp(), r["id"]])
        else:
            d.execute("UPDATE equipment SET hidden=?, updated_at=? WHERE id=?", (1 if action == "remove" else 0, stamp(), r["id"]))
        audit("equipment", r["id"], "bulk_" + action, {"name": r["name"], **changes})
    if changes:
        remember_list_values("equipment", changes)
    d.commit()
    return jsonify(ok=True, updated=len(rows))


@app.delete("/api/equipment/<int:eid>")
def equipment_remove(eid):
    """Remove from the equipment list. The row is kept (hidden) so a re-import doesn't bring it back,
    and past changes/issues that mention it are untouched."""
    if not db().execute("UPDATE equipment SET hidden=1, updated_at=? WHERE id=?", (stamp(), eid)).rowcount:
        abort(404)
    db().commit()
    return jsonify(ok=True)


@app.post("/api/equipment/<int:eid>/restore")
def equipment_restore(eid):
    if not db().execute("UPDATE equipment SET hidden=0, updated_at=? WHERE id=?", (stamp(), eid)).rowcount:
        abort(404)
    db().commit()
    return jsonify(ok=True)


def parse_inventory(data):
    """Parse a Grass Valley Cerebrum device-inventory export into one dict per frame (device).

    The export is UTF-16 XML: <Frame> = one device, slot 0 = base unit (versions, serial, MAC),
    slots 1+ = modules, each with their own software version.
    """
    import xml.etree.ElementTree as ET
    if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        text = data.decode("utf-16")
    else:
        text = data.decode("utf-8-sig", errors="replace")
    start = text.find("<inventory")
    if start < 0:
        raise ValueError("Not a Cerebrum inventory file (no <inventory> element)")
    root = ET.fromstring(text[start:])
    g = lambda c, t: (c.findtext(t) or "").strip()  # noqa: E731
    devices, file_time = [], g(root, "time")
    for frame in root.findall("Frame"):
        cards = sorted(frame.findall("Card"), key=lambda c: int(g(c, "Slot") or 0))
        if not cards:
            continue
        base = cards[0]
        name = g(base, "Device-Name") or next((g(c, "Device-Name") for c in cards if g(c, "Device-Name")), "")
        if not name:
            continue
        comps = []
        for c in cards:
            if g(c, "SW-Version") or g(c, "HW-Version"):
                slot = int(g(c, "Slot") or 0)
                label = "Platform" if slot == 0 else (g(c, "Card_Description") or g(c, "Card_Type"))
                comps.append({"slot": slot, "label": label, "type": g(c, "Card_Type"),
                              "sw": g(c, "SW-Version") or None, "hw": g(c, "HW-Version") or None})
        described = next((c for c in cards if g(c, "Card_Description")), None)
        model = (f"{g(described, 'Card_Description')} ({g(described, 'Card_Type')})" if described else g(base, "Card_Type"))
        devices.append({"name": name, "model": model or None, "ip": g(base, "IP-Address") or g(base, "IPAddress") or None,
                        "serial": g(base, "Serial-Number") or None, "product_code": g(base, "Product-Code") or None,
                        "components": comps})
    return devices, file_time


@app.post("/api/inventory/import")
def inventory_import():
    """Upload a Cerebrum inventory export (raw request body). Idempotent; reports version changes."""
    data = request.get_data()
    if not data:
        abort(400, "empty upload")
    try:
        devices, file_time = parse_inventory(data)
    except Exception as exc:  # malformed XML, wrong file type, bad encoding
        abort(400, f"Could not read inventory file: {exc}")
    d = db()
    added = updated = unchanged = skipped_removed = 0
    version_changes = []
    seen = set()
    for dev in devices:
        if dev["name"].lower() in seen:
            continue  # same device name in two frames: keep the first
        seen.add(dev["name"].lower())
        # Match on the inventory's own name first so a renamed device isn't re-added as a duplicate.
        old = d.execute("SELECT * FROM equipment WHERE inv_key = ? COLLATE NOCASE", (dev["name"],)).fetchone() \
            or d.execute("SELECT * FROM equipment WHERE name = ? COLLATE NOCASE", (dev["name"],)).fetchone()
        comps_json = json.dumps(dev["components"])
        if not old:
            d.execute("INSERT INTO equipment (name, inv_key, model, ip, serial, product_code, components, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                      (dev["name"], dev["name"], dev["model"], dev["ip"], dev["serial"], dev["product_code"], comps_json, stamp()))
            added += 1
            continue
        if old["hidden"]:
            skipped_removed += 1  # the user removed this device; don't resurrect it
            continue
        old_sw = {(x["slot"], x["label"]): x.get("sw") for x in json.loads(old["components"])}
        for x in dev["components"]:
            prev = old_sw.get((x["slot"], x["label"]))
            if prev and x.get("sw") and prev != x["sw"]:
                version_changes.append({"name": dev["name"], "component": x["label"], "from": prev, "to": x["sw"]})
        new_vals = (dev["model"], dev["ip"], dev["serial"], dev["product_code"], comps_json)
        if old["edited"]:
            # name/model/IP/serial were edited by hand: keep them, refresh versions only
            if comps_json == old["components"]:
                unchanged += 1
            else:
                d.execute("UPDATE equipment SET components=?, updated_at=? WHERE id=?", (comps_json, stamp(), old["id"]))
                updated += 1
        elif new_vals == (old["model"], old["ip"], old["serial"], old["product_code"], old["components"]):
            unchanged += 1
        else:
            d.execute("UPDATE equipment SET model=?, ip=?, serial=?, product_code=?, components=?, updated_at=? WHERE id=?",
                      new_vals + (stamp(), old["id"]))
            updated += 1
    summary = {"at": stamp(), "file_time": file_time, "devices": len(seen)}
    d.execute("INSERT OR REPLACE INTO meta (k, v) VALUES ('inventory_import', ?)", (json.dumps(summary),))
    d.commit()
    return jsonify(added=added, updated=updated, unchanged=unchanged, skipped_removed=skipped_removed,
                   version_changes=version_changes, **summary)


@app.get("/api/export/<kind>.csv")
def export_csv(kind):
    cfg = get_kind(kind)
    rows = fetch_list(kind, request.args)
    cols = ["id"] + cfg["cols"] + ["created_at", "updated_at"]
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(cols + ["notes"])
    for r in rows:
        notes = db().execute("SELECT created_at, author, body FROM notes WHERE parent_kind=? AND parent_id=? ORDER BY id",
                             (kind, r["id"])).fetchall()
        joined = " | ".join(f"[{n['created_at']}{' ' + n['author'] if n['author'] else ''}] {n['body']}" for n in notes)
        w.writerow([r.get(c) for c in cols] + [joined])
    name = {"changes": "changes", "issues": "issues", "access": "vendor-access"}[kind]
    return Response("\ufeff" + buf.getvalue(), mimetype="text/csv",
                    headers={"Content-Disposition": f"attachment; filename={name}-{now()[:10]}.csv"})


@app.errorhandler(400)
@app.errorhandler(404)
def json_error(e):
    if request.path.startswith("/api/"):
        return jsonify(error=getattr(e, "description", str(e))), e.code
    return e


init_db()

if __name__ == "__main__":
    from waitress import serve
    port = int(os.environ.get("PORT", "8080"))
    print(f"ENG Tracker listening on :{port}, data in {os.path.abspath(DATA_DIR)}", flush=True)
    serve(app, host="0.0.0.0", port=port, threads=8)
