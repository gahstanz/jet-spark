"""Jet Spark: a database IDE that runs in your browser.

Run:  python app.py          (then open http://127.0.0.1:8765)
Env:  JETSPARK_HOME          where workspaces are stored (default ~/.jetspark)
      JETSPARK_PORT          port to listen on (default 8765)
      JETSPARK_NO_BROWSER=1  don't open a browser tab
      (The older JET_SPARK_* names still work.)
"""
from __future__ import annotations

import os
import sys
import threading
import webbrowser
from pathlib import Path
from urllib.parse import unquote

import sqlparse
from flask import Blueprint, Flask, abort, g, jsonify, request, send_from_directory

import db
import dbeaver
import updater
import workspaces as ws

# In a PyInstaller build, bundled files are unpacked under sys._MEIPASS.
ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))


def env(name: str, default: str = "") -> str:
    return os.environ.get(f"JETSPARK_{name}") or os.environ.get(f"JET_SPARK_{name}") or default


PORT = int(env("PORT", "8765"))

app = Flask(__name__, static_folder=str(ROOT / "static"), static_url_path="/static")


@app.before_request
def guard():
    # Only answer requests addressed to localhost. This blocks DNS-rebinding attacks.
    if request.host.rsplit(":", 1)[0] not in ("127.0.0.1", "localhost", "[::1]"):
        abort(403)
    # A custom header forces a CORS preflight, so other websites can't drive the API.
    if request.path.startswith("/api/") and request.headers.get("X-Jet-Spark") != "1":
        abort(403)


@app.errorhandler(Exception)
def on_error(e):
    code = getattr(e, "code", None)
    if isinstance(code, int):
        return jsonify(error=getattr(e, "description", str(e))), code
    if isinstance(e, ws.Conflict):
        return jsonify(error=str(e), conflict=True), 409
    status = 404 if isinstance(e, (KeyError, FileNotFoundError)) else 400
    msg = str(e.args[0] if isinstance(e, KeyError) and e.args else db.error_text(e))
    cid = (request.view_args or {}).get("cid")
    if cid and g.get("wid"):  # "server closed the connection" means little without the tunnel's reason
        msg += db.tunnel_note(g.wid, cid)
    return jsonify(error=msg), status


def body() -> dict:
    return request.get_json(silent=True) or {}


@app.get("/")
def index():
    return send_from_directory(ROOT / "static", "index.html")


@app.get("/api/drivers")
def drivers():
    return jsonify(db.DRIVERS)


@app.post("/api/format")
def format_sql():
    sql = body().get("sql") or ""
    return jsonify(sql=sqlparse.format(sql, reindent=True, keyword_case="upper", indent_width=4))


# ---------------------------------------------------------------- updates
@app.get("/api/update")
def update_check():
    return jsonify(updater.check(force=request.args.get("force") == "1"))


@app.post("/api/update/skip")
def update_skip():
    updater.skip(str(body().get("version") or ""))
    return jsonify(ok=True)


@app.post("/api/update/download")
def update_download():
    return jsonify(updater.download())


@app.get("/api/update/progress")
def update_progress():
    return jsonify(updater.progress())


@app.post("/api/update/apply")
def update_apply():
    updater.apply()
    return jsonify(ok=True)


# ---------------------------------------------------------------- workspaces
@app.get("/api/workspaces")
def list_workspaces():
    return jsonify(ws.list_workspaces())


@app.post("/api/workspaces")
def create_workspace():
    return jsonify(ws.create(body().get("name")))


@app.put("/api/workspaces/<wid>")
def rename_workspace(wid):
    return jsonify(ws.rename(wid, body().get("name")))


@app.delete("/api/workspaces/<wid>")
def delete_workspace(wid):
    db.dispose_workspace(wid)
    ws.delete(wid)
    return jsonify(ok=True)


# Everything below belongs to one workspace: /api/w/<wid>/...
w = Blueprint("workspace", __name__, url_prefix="/api/w/<wid>")


@w.url_value_preprocessor
def pull_wid(endpoint, values):
    g.wid = values.pop("wid")
    ws.get(g.wid)  # 404 for unknown workspaces


@w.post("/activate")
def activate():
    ws.set_last_active(g.wid)
    return jsonify(ok=True)


@w.get("/state")
def get_state():
    return jsonify(ws.get_state(g.wid))


@w.put("/state")
def put_state():
    ws.save_state(g.wid, body())
    return jsonify(ok=True)


# ---------------------------------------------------------------- data sources
@w.get("/connections")
def connections():
    return jsonify(db.list_connections(g.wid))


@w.get("/connections/status")
def connection_status():
    """{connection id: true} for data sources that currently hold a live connection."""
    return jsonify(db.connection_status(g.wid))


@w.post("/connections")
def create_connection():
    return jsonify(db.save_connection(g.wid, body()))


@w.put("/connections/<cid>")
def update_connection(cid):
    return jsonify(db.save_connection(g.wid, body(), cid))


@w.delete("/connections/<cid>")
def remove_connection(cid):
    db.delete_connection(g.wid, cid)
    return jsonify(ok=True)


@w.post("/connections/<cid>/copy")
def copy_connection(cid):
    return jsonify(db.copy_connection(g.wid, cid, body().get("target")))


@w.post("/connections/test")
def test_connection():
    return jsonify(db.test_connection(g.wid, body()))


@w.post("/connections/<cid>/disconnect")
def disconnect(cid):
    db.dispose_engine(g.wid, cid)
    return jsonify(ok=True)


# ---------------------------------------------------------------- introspection
@w.get("/connections/<cid>/databases")
def databases(cid):
    return jsonify(db.databases(g.wid, cid))


@w.get("/connections/<cid>/schemas")
def schemas(cid):
    return jsonify(db.schemas(g.wid, cid))


@w.get("/connections/<cid>/objects")
def objects(cid):
    return jsonify(db.objects(g.wid, cid, request.args.get("schema")))


@w.get("/connections/<cid>/table")
def table(cid):
    a = request.args
    return jsonify(db.table_info(g.wid, cid, a.get("schema"), a["name"], a.get("kind", "table")))


@w.get("/connections/<cid>/completion")
def completion(cid):
    return jsonify(db.completion(g.wid, cid, request.args.get("schema") or None))


# ---------------------------------------------------------------- consoles
def console_id() -> str:
    return str(body().get("console_id") or "default")


@w.post("/connections/<cid>/query")
def query(cid):
    b = body()
    max_rows = max(1, min(int(b.get("max_rows") or 500), 100_000))
    results = db.run_statements(g.wid, cid, console_id(), b.get("statements") or [], max_rows,
                                b.get("schema") or None, bool(b.get("manual")))
    return jsonify(results=results, txn=db.session_state(g.wid, cid, console_id()))


@w.get("/connections/<cid>/txn")
def txn_state(cid):
    return jsonify(db.session_state(g.wid, cid, request.args.get("console_id") or "default"))


@w.post("/connections/<cid>/commit")
def commit(cid):
    return jsonify(db.end_transaction(g.wid, cid, console_id(), commit=True))


@w.post("/connections/<cid>/rollback")
def rollback(cid):
    return jsonify(db.end_transaction(g.wid, cid, console_id(), commit=False))


@w.post("/connections/<cid>/cancel")
def cancel(cid):
    db.cancel(g.wid, cid, console_id())
    return jsonify(ok=True)


@w.post("/connections/<cid>/reconnect")
def reconnect(cid):
    db.close_session(g.wid, cid, console_id())
    return jsonify(ok=True)


# ---------------------------------------------------------------- table editor
@w.post("/connections/<cid>/data")
def data(cid):
    b = body()
    return jsonify(db.table_data(g.wid, cid, b.get("schema"), b["table"], b.get("where") or "",
                                 b.get("order_by") or "", b.get("sort"),
                                 max(1, min(int(b.get("limit") or 200), 10_000)), max(0, int(b.get("offset") or 0))))


@w.post("/connections/<cid>/apply")
def apply(cid):
    b = body()
    return jsonify(db.apply_changes(g.wid, cid, b.get("schema"), b["table"], b.get("updates") or [],
                                    b.get("inserts") or [], b.get("deletes") or []))


# ---------------------------------------------------------------- history
@w.get("/history")
def history():
    return jsonify(db.get_history(g.wid))


@w.delete("/history")
def clear_history():
    db.clear_history(g.wid)
    return jsonify(ok=True)


# ---------------------------------------------------------------- folders & files
@w.get("/folders")
def folders():
    return jsonify(ws.folders(g.wid))


@w.post("/folders")
def attach_folder():
    b = body()
    return jsonify(ws.attach_folder(g.wid, b.get("path"), b.get("name")))


@w.delete("/folders/<fid>")
def detach_folder(fid):
    ws.detach_folder(g.wid, fid)
    return jsonify(ok=True)


@w.get("/files/list")
def list_files():
    return jsonify(ws.list_dir(g.wid, request.args["folder"], request.args.get("path", "")))


@w.get("/files/read")
def read_file():
    return jsonify(ws.read_file(g.wid, request.args["folder"], request.args["path"]))


@w.put("/files/write")
def write_file():
    b = body()
    return jsonify(ws.write_file(g.wid, b["folder"], b["path"], b.get("content") or "", b.get("mtime"),
                                 bool(b.get("overwrite")), b.get("eol") or "\n", bool(b.get("bom"))))


@w.post("/files/create")
def create_file():
    b = body()
    return jsonify(ws.create_entry(g.wid, b["folder"], b.get("parent") or "", b.get("name"), b.get("kind") or "file"))


@w.post("/files/rename")
def rename_file():
    b = body()
    return jsonify(ws.rename_entry(g.wid, b["folder"], b["path"], b.get("name")))


@w.post("/files/delete")
def delete_file():
    b = body()
    ws.delete_entry(g.wid, b["folder"], b["path"])
    return jsonify(ok=True)


# ---------------------------------------------------------------- import from DBeaver
@w.get("/import/dbeaver")
def dbeaver_scan():
    return jsonify(dbeaver.scan(g.wid, request.args.get("path") or None, request.args.get("archive") or None))


@w.post("/import/dbeaver/upload")
def dbeaver_upload():
    """The raw bytes of a .dbp project export. Returns its connections, like GET /import/dbeaver."""
    if (request.content_length or 0) > dbeaver.MAX_DBP_BYTES:
        abort(413, "That file is too large to be a DBeaver project export.")
    name = unquote(request.headers.get("X-File-Name") or "project.dbp")
    token = dbeaver.load_archive(request.get_data(), name)
    return jsonify(dbeaver.scan(g.wid, archive=token))


@w.post("/import/dbeaver")
def dbeaver_import():
    b = body()
    return jsonify(dbeaver.import_connections(g.wid, b.get("items") or [], b.get("path") or None,
                                              bool(b.get("credentials", True)), bool(b.get("folders", True)),
                                              b.get("archive") or None))


app.register_blueprint(w)


def startup() -> None:
    updater.cleanup()
    result = ws.migrate()
    for note in result["notes"]:
        print("  " + note)
    if result["fresh_workspace"]:
        db.ensure_demo(result["fresh_workspace"])
    db.encrypt_saved_passwords()


if __name__ == "__main__":
    startup()
    url = f"http://127.0.0.1:{PORT}"
    print(f"Jet Spark is running at {url}  (Ctrl+C to stop)")
    print(f"Workspaces are stored in {ws.HOME}")
    if not env("NO_BROWSER"):
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    app.run(host="127.0.0.1", port=PORT, threaded=True, debug=False)
