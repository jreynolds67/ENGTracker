# ENG Tracker

LAN-only web app for a broadcast engineering team to log **what changed, when, and who did it**, track **in-progress issues** (including ones **waiting on a vendor**), and keep the **vendor access log** (remote sessions, on-site visits) that compliance requires.

No internet access needed at runtime: no CDN assets, no external calls. Data lives in one SQLite file.

## What it tracks

| Page | Purpose |
|---|---|
| **Dashboard** | Waiting-on-vendor items, active issues, vendor sessions currently open, recent changes |
| **Changes** | When, location, equipment, change type, version *from → to*, engineer, ticket, summary, notes |
| **Issues** | Title, status (Open / In Progress / Waiting on Vendor / Monitoring / Resolved), location, equipment, owner, vendor + vendor ticket #, "waiting since", notes |
| **Vendor Access** | Vendor, technician, method (remote / on-site / phone), start/end, reason, who authorized/supervised it, location/system, ticket, link to an issue. Sessions with no end time show **IN PROGRESS** until ended |
| **Timeline** | All of the above merged by date. Pick *"problem started around"* a date and a ± window to see everything that happened near it, optionally filtered by location/equipment |
| **Equipment** | Every device from the imported Cerebrum inventory (model, IP, serial, software/hardware versions per component) next to its last logged change. Flags **⚠ check log** when the inventory reports versions that don't match the last logged change, a hint that a change was never written down. Click a device for its full change history |
| **Lists** | Manage the Location / Engineer / Vendor pick-lists |

Details:

- **Locations, engineers and vendors** are drop-downs; choose **＋ Add new…** on any form to add one, and it joins the list automatically. Remove entries on the *Lists* page (existing records keep their text).
- **Equipment** is free text with suggestions from the imported inventory plus anything already logged. Use the inventory names so the Equipment page and filters line up.
- **Cerebrum inventory import**: on the *Equipment* page, **Import Cerebrum inventory…** takes the XML device inventory export (UTF-16, `<Frame>` per device, slot 0 = base unit, slots 1+ = modules). It is safe to re-import any time: new devices are added, changed ones updated, and the result lists every component whose **software version changed since the previous import** with a *Log change* button that pre-fills the change form. Suggested routine: re-import after each maintenance window.
- On the **New change** form, picking a device shows the versions the inventory reports as buttons; click one to fill *Version from*.
- **Notes**: every change, issue and vendor session has an append-only notes thread. Changing an issue's status adds a system note automatically.
- **Audit trail**: editing records every field change with a timestamp (see *Edit history* in a record). Deleting is a soft delete: the record disappears from the app but a full copy stays in the database. This matters for the vendor access log.
- **CSV export** on each list (respects current filters), notes included.
- The app has **no login**: it assumes a trusted LAN. Timestamps are server local time (set `TZ`).

## Deploy with Portainer

1. In Portainer: **Stacks → Add stack → Repository** (or Web editor and paste `docker-compose.yml`), pointing at this repo, compose path `docker-compose.yml`.
2. Edit `TZ` in `docker-compose.yml` if the facility isn't on Eastern time.
3. Deploy, then browse to `http://10.10.251.98`.

The container joins the existing Companion **ipvlan** network (`companion_companion_net`, 10.10.251.0/24) with a fixed IP, like LiveScheduleSheets, so it serves on port 80 with no port mapping. Set the `COMPANION_NETWORK` stack variable if that network's Docker name differs. The Docker host itself can't reach ipvlan containers; use another machine on the LAN. For plain Docker without that network, remove the `networks:` blocks, drop `PORT: "80"` and add `ports: ["8080:8080"]`.

The build step runs `pip install flask waitress`, so the **build** needs access to PyPI (or a mirror) once; **runtime** needs no internet.

### Pre-populating lists

On first start the lists get defaults (generic locations, and the vendors seen in the Cerebrum inventory: Grass Valley, Cisco, Riedel, Adder, Daktronics, TSL). To start with your real lists instead, copy `seed.example.json` to `seed.json`, edit it, and place it in the data volume (`/data/seed.json`) **before** the first start. After the first run, manage lists from the *Lists* page; the seed file is ignored.

### Backups

Everything is in the `eng-tracker-data` volume (`/data/tracker.db`, SQLite WAL mode). Back that volume up. For a consistent copy while running:

```bash
docker exec eng-tracker python -c "import sqlite3; s=sqlite3.connect('/data/tracker.db'); d=sqlite3.connect('/data/backup.db'); s.backup(d)"
```

### Inventory files stay out of git

Inventory exports contain IPs, MAC addresses and serial numbers. `.gitignore` excludes `inventory*.xml`; import the file through the web UI rather than committing it.

## Run locally (no Docker)

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
DATA_DIR=./data .venv/bin/python -m app.server    # http://localhost:8080
```

## Layout

```
app/server.py          Flask API + SQLite schema (waitress serves it)
app/static/            index.html, app.js, style.css (no build step, no dependencies)
Dockerfile, docker-compose.yml, requirements.txt, seed.example.json
```

## Keeping docs current

Update this README in the same commit as any change to behavior, fields, or deployment.
