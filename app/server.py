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
    "vendors": [],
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
NOTE_PARENTS = {"changes": "changes", "issues": "issues", "access": "vendor_access"}
LIST_KINDS = {"locations": "location", "engineers": "engineer", "vendors": "vendor"}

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
        """SELECT DISTINCT equipment FROM (
             SELECT equipment FROM changes WHERE deleted=0 UNION SELECT equipment FROM issues WHERE deleted=0
             UNION SELECT equipment FROM vendor_access WHERE deleted=0)
           WHERE equipment IS NOT NULL AND equipment != '' ORDER BY equipment COLLATE NOCASE""")]
    return jsonify(lists=lists, equipment=equipment, issue_statuses=ISSUE_STATUSES,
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
    """Everything that happened in a window, across all three record types, newest first."""
    out = []
    for kind in KINDS:
        for r in fetch_list(kind, request.args):
            r["kind"] = kind
            r["when"] = r[KINDS[kind]["when"]]
            out.append(r)
    out.sort(key=lambda r: (r["when"], r["id"]), reverse=True)
    return jsonify(out)


@app.get("/api/equipment")
def equipment_summary():
    """Per-equipment 'what version is it on, and when did that change' from the change log."""
    rows = db().execute(
        """SELECT c.* FROM changes c
           WHERE c.deleted=0 AND c.id = (
             SELECT c2.id FROM changes c2 WHERE c2.deleted=0 AND c2.equipment = c.equipment COLLATE NOCASE
             ORDER BY c2.occurred_at DESC, c2.id DESC LIMIT 1)
           ORDER BY c.equipment COLLATE NOCASE""")
    counts = {r["e"].lower(): r["n"] for r in db().execute(
        "SELECT equipment e, COUNT(*) n FROM changes WHERE deleted=0 GROUP BY equipment COLLATE NOCASE")}
    out = []
    for r in rows:
        d = row_dict(r)
        d["change_count"] = counts.get(r["equipment"].lower(), 1)
        out.append(d)
    return jsonify(out)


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
