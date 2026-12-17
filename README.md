# ENG Tracker

LAN-only web app for a broadcast engineering team to log **what changed, when, and who did it**, track **in-progress issues** (including ones **waiting on a vendor**), and keep the **vendor access log** (remote sessions, on-site visits) that compliance requires.

No internet access needed at runtime: no CDN assets, no external calls. Data lives in one SQLite file.

## What it tracks

| Page | Purpose |
|---|---|
| **Dashboard** (home) | One **quick-entry card** for logging a change, reporting an issue or logging vendor access (switch with Alt+1/2/3); counts of unresolved issues / waiting on vendor / open vendor sessions; the waiting-on-vendor list, other active issues, open vendor sessions (press `X` to end one) and recent activity |
| **Activity** | **Changes, issues and vendor access in one list**, newest first. Tick which types to show and filter by search text, status (e.g. *Waiting on Vendor*, *vendor sessions in progress*), location, equipment, person, vendor and dates. *Problem started around* + a ± window shows everything near the day a problem began. Per-type CSV export respects the filters. Create any record type from here too |
| **Equipment** | Your equipment list: location, vendor, model, IP, serial, versions from the Cerebrum inventory, and the last logged change. **Add**, **edit** and **remove** items; flags **⚠ check log** when the inventory's versions don't match the last logged change (a hint that a change was never written down). Click a device for its change history |
| **Lists** | Manage the Location / Engineer / Vendor pick-lists: add, **rename** (optionally rewriting existing records) or remove |

Details:

- **Locations, engineers and vendors** are drop-downs; choose **＋ Add new…** on any form to add one, and it joins the list automatically. Remove entries on the *Lists* page (existing records keep their text).
- **Equipment** is free text with suggestions from the equipment list plus anything already logged. Each item can carry a **Vendor** and **Location**: typing a new one adds it to the Vendor / Location pick-list, and picking that equipment on a change, issue or vendor-access form pre-fills its location and vendor.
- **Editing equipment**: add items by hand (e.g. systems the inventory doesn't cover), edit name/model/IP/serial/vendor/location, or remove them. Renaming can also rename the item in existing records (each record's edit history notes it). **Remove** hides the item, keeps all past records, and a re-import won't bring it back (*Show → Removed* to restore). Hand-edited fields survive re-imports; only version numbers refresh.
- **Renaming a pick-list entry** (Lists page) can likewise update existing records; untick to change only the list. Equipment's own vendor/location always follows a rename.
- **Cerebrum inventory import**: on the *Equipment* page, **Import Cerebrum inventory…** takes the XML device inventory export (UTF-16, `<Frame>` per device, slot 0 = base unit, slots 1+ = modules). It is safe to re-import any time: new devices are added, changed ones updated, and the result lists every component whose **software version changed since the previous import** with a *Log change* button that pre-fills the change form. Suggested routine: re-import after each maintenance window.
- On the **New change** form, picking a device shows the versions the inventory reports as buttons; click one to fill *Version from*.
- **Notes**: every change, issue and vendor session has an append-only notes thread. Changing an issue's status adds a system note automatically.
- **Audit trail**: editing records every field change with a timestamp (see *Edit history* in a record). Deleting is a soft delete: the record disappears from the app but a full copy stays in the database. This matters for the vendor access log.
- **CSV export** on each list (respects current filters), notes included.
- The app has **no login**: it assumes a trusted LAN. Timestamps are server local time (set `TZ`).

## Keyboard-first

Everything can be done without the mouse. The cursor is in the quick-entry card as soon as the dashboard opens.

- **Type-ahead fields.** Equipment, location, engineer, vendor etc. match as you type (`mv 03` finds `NEU-MV-03`; punctuation is ignored). **Tab** or **Enter** accepts the highlighted suggestion; a name that isn't in the list is simply kept and added to the list on save.
- **Smart defaults.** Choosing equipment fills its location and vendor, and "Version from" with the last version logged for it. Your name is remembered.
- **Enter saves.** **Ctrl+Enter** saves and keeps the shared values (version, summary, location, vendor...) so rolling one update across many devices is `mv 04`, Tab, Ctrl+Enter, `mv 05`, Tab, Ctrl+Enter...
- **Undo.** **Alt+Z** removes the last thing you logged.
- **Alt+M** shows or hides the optional fields (time, type, ticket, notes).

| Key | Does |
|---|---|
| `Alt+1` `Alt+2` `Alt+3` | Change / Issue / Vendor access form (works anywhere) |
| `C` `I` `V` | Same, when you're not typing in a field |
| `D` `A` `E` `L` | Go to Dashboard / Activity / Equipment / Lists |
| `/` | Search the page |
| `J` `K` or arrows, `Enter` | Move through rows, open one |
| `N` | New item on the page (equipment on the Equipment page) |
| In a record: `E` edit, `N` note (Ctrl+Enter sends), `X` end vendor session; in equipment: `E` edit, `C` log change, `R` remove | |
| Equipment page: `Space` tick a row, `Ctrl+A` tick all shown, `B` set location/vendor on ticked rows, `R` remove/restore them, `Esc` clear | Bulk configure, e.g. search `neuron-bridge`, Ctrl+A, B |
| `?` | Show all shortcuts |
| `Esc` | Close a dialog or leave the field |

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
app/server.py          Flask API + SQLite schema (waitress serves it); older databases are migrated automatically on start
app/static/            index.html, app.js, style.css (no build step, no dependencies)
Dockerfile, docker-compose.yml, requirements.txt, seed.example.json
```

## Keeping docs current

Update this README in the same commit as any change to behavior, fields, or deployment.
