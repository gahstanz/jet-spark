"""Workspaces for Jet Spark.

Each workspace has its own data sources, query history and saved console state.
It also has a built-in folder for SQL files, and you can attach other folders on disk.

    ~/.jetspark/
      workspaces.json             registry: [{id, name, dir}] + last_active
      demo.sqlite
      workspaces/<dir>/
        connections.json  history.json  state.json
        files/                    the built-in folder
"""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from pathlib import Path

LEGACY_HOME = Path.home() / ".jet_spark"
_ENV_HOME = os.environ.get("JETSPARK_HOME") or os.environ.get("JET_SPARK_HOME")
HOME = Path(_ENV_HOME) if _ENV_HOME else Path.home() / ".jetspark"
WS_ROOT = HOME / "workspaces"
REGISTRY = HOME / "workspaces.json"
BUILTIN = "builtin"
MAX_FILE_BYTES = 5 * 1024 * 1024
HIDDEN_DIRS = {"node_modules", "__pycache__"}
WINDOWS_RESERVED = {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}

_lock = threading.RLock()


class Conflict(Exception):
    """A file was changed on disk after Jet Spark read it, or it already exists."""


# --------------------------------------------------------------------------- json helpers

def read_json(path: Path, default):
    try:
        return json.loads(path.read_text("utf-8"))
    except FileNotFoundError:
        return default
    except json.JSONDecodeError as e:
        raise ValueError(f"{path} is not valid JSON: {e}") from e


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, indent=2), "utf-8")
    os.replace(tmp, path)


# --------------------------------------------------------------------------- registry

def _registry() -> dict:
    r = read_json(REGISTRY, {})
    r.setdefault("workspaces", [])
    r.setdefault("last_active", None)
    return r


def _public(w: dict) -> dict:
    return {"id": w["id"], "name": w["name"], "path": str(WS_ROOT / w["dir"])}


def list_workspaces() -> dict:
    r = _registry()
    return {"workspaces": [_public(w) for w in r["workspaces"]], "last_active": r["last_active"]}


def get(wid: str) -> dict:
    for w in _registry()["workspaces"]:
        if w["id"] == wid:
            return w
    raise KeyError(f"Unknown workspace: {wid}")


def ws_dir(wid: str) -> Path:
    return WS_ROOT / get(wid)["dir"]


def conn_file(wid: str) -> Path:
    return ws_dir(wid) / "connections.json"


def history_file(wid: str) -> Path:
    return ws_dir(wid) / "history.json"


def state_file(wid: str) -> Path:
    return ws_dir(wid) / "state.json"


def files_dir(wid: str) -> Path:
    return ws_dir(wid) / "files"


def _clean_name(name) -> str:
    name = str(name or "").strip()
    if not name:
        raise ValueError("Enter a workspace name.")
    if len(name) > 80:
        raise ValueError("Workspace names can be at most 80 characters.")
    return name


def _base_slug(name: str) -> str:
    s = re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-.").lower() or "workspace"
    return s + "-ws" if s in WINDOWS_RESERVED else s


def _unique_slug(name: str, taken: set) -> str:
    base = s = _base_slug(name)
    n = 2
    while s in taken or (WS_ROOT / s).exists():
        s = f"{base}-{n}"
        n += 1
    return s


def _check_unique(r: dict, name: str, except_id: str | None = None) -> None:
    if any(w["name"].lower() == name.lower() and w["id"] != except_id for w in r["workspaces"]):
        raise ValueError(f"A workspace called {name!r} already exists.")


def create(name) -> dict:
    with _lock:
        r = _registry()
        name = _clean_name(name)
        _check_unique(r, name)
        w = {"id": uuid.uuid4().hex[:12], "name": name,
             "dir": _unique_slug(name, {x["dir"] for x in r["workspaces"]})}
        (WS_ROOT / w["dir"] / "files").mkdir(parents=True, exist_ok=True)
        r["workspaces"].append(w)
        r["last_active"] = r["last_active"] or w["id"]
        write_json(REGISTRY, r)
        return _public(w)


def rename(wid: str, name) -> dict:
    with _lock:
        r = _registry()
        w = next((x for x in r["workspaces"] if x["id"] == wid), None)
        if w is None:
            raise KeyError(f"Unknown workspace: {wid}")
        name = _clean_name(name)
        _check_unique(r, name, wid)
        if _base_slug(name) != w["dir"]:
            new_dir = _unique_slug(name, {x["dir"] for x in r["workspaces"] if x is not w})
            try:
                os.replace(WS_ROOT / w["dir"], WS_ROOT / new_dir)
                w["dir"] = new_dir
            except OSError:
                pass  # e.g. a file inside is open elsewhere; keep the old folder name
        w["name"] = name
        write_json(REGISTRY, r)
        return _public(w)


def delete(wid: str) -> None:
    with _lock:
        r = _registry()
        w = next((x for x in r["workspaces"] if x["id"] == wid), None)
        if w is None:
            raise KeyError(f"Unknown workspace: {wid}")
        if len(r["workspaces"]) == 1:
            raise ValueError("You can't delete the only workspace.")
        shutil.rmtree(WS_ROOT / w["dir"], ignore_errors=True)
        r["workspaces"].remove(w)
        if r["last_active"] == wid:
            r["last_active"] = r["workspaces"][0]["id"]
        write_json(REGISTRY, r)


def set_last_active(wid: str) -> None:
    with _lock:
        r = _registry()
        get(wid)
        r["last_active"] = wid
        write_json(REGISTRY, r)


# --------------------------------------------------------------------------- saved UI state

CLIENT_STATE_KEYS = ("consoles", "fileBindings", "activeTab")


def get_state(wid: str) -> dict:
    s = read_json(state_file(wid), {})
    s.setdefault("consoles", [])
    s.setdefault("fileBindings", {})
    s.setdefault("activeTab", None)
    s.setdefault("folders", [])
    return s


def save_state(wid: str, data: dict) -> dict:
    """Store the browser's state. The folder list is managed on the server and isn't overwritten."""
    with _lock:
        s = get_state(wid)
        for k in CLIENT_STATE_KEYS:
            if k in data:
                s[k] = data[k]
        write_json(state_file(wid), s)
        return s


# --------------------------------------------------------------------------- folders

def folders(wid: str) -> list:
    out = [{"id": BUILTIN, "name": "Files", "path": str(files_dir(wid)), "builtin": True, "missing": False}]
    for f in get_state(wid)["folders"]:
        out.append({**f, "builtin": False, "missing": not Path(f["path"]).is_dir()})
    return out


def attach_folder(wid: str, path, name=None) -> dict:
    raw = str(path or "").strip().strip('"')
    if not raw:
        raise ValueError("Enter the folder's full path.")
    p = Path(os.path.expandvars(os.path.expanduser(raw)))
    if not p.is_absolute():
        raise ValueError(r"Enter a full path, such as S:\reports\sql")
    p = p.resolve()
    if not p.is_dir():
        raise ValueError(f"Folder not found: {p}")
    with _lock:
        s = get_state(wid)
        if any(Path(f["path"]) == p for f in s["folders"]) or p == files_dir(wid).resolve():
            raise ValueError(f"{p} is already in this workspace.")
        f = {"id": uuid.uuid4().hex[:8], "name": str(name or "").strip() or p.name or str(p), "path": str(p)}
        s["folders"].append(f)
        write_json(state_file(wid), s)
        return {**f, "builtin": False, "missing": False}


def detach_folder(wid: str, fid: str) -> None:
    """Remove an attached folder from the workspace. Its files stay on disk."""
    if fid == BUILTIN:
        raise ValueError("The workspace's own folder can't be detached.")
    with _lock:
        s = get_state(wid)
        s["folders"] = [f for f in s["folders"] if f["id"] != fid]
        s["fileBindings"] = {k: v for k, v in s["fileBindings"].items() if not k.startswith(fid + ":")}
        write_json(state_file(wid), s)


def _root(wid: str, fid: str) -> Path:
    if fid == BUILTIN:
        d = files_dir(wid)
        d.mkdir(parents=True, exist_ok=True)
        return d.resolve()
    for f in get_state(wid)["folders"]:
        if f["id"] == fid:
            p = Path(f["path"])
            if not p.is_dir():
                raise ValueError(f"Folder not found: {p}")
            return p.resolve()
    raise KeyError(f"Unknown folder: {fid}")


def safe_path(root: Path, rel) -> Path:
    """Resolve rel inside root. Reject anything that escapes it (.., absolute paths, drives, streams)."""
    rel = str(rel or "").replace("\\", "/").strip("/")
    if ":" in rel:
        raise ValueError("Invalid path.")
    p = (root / rel).resolve()
    if p != root and not p.is_relative_to(root):
        raise ValueError("Path is outside the folder.")
    return p


def _rel(root: Path, p: Path) -> str:
    return p.relative_to(root).as_posix()


def _mtime(p: Path) -> str:
    return str(p.stat().st_mtime_ns)  # a string, because JavaScript numbers can't hold it exactly


def list_dir(wid: str, fid: str, rel: str = "") -> list:
    root = _root(wid, fid)
    d = safe_path(root, rel)
    if not d.is_dir():
        raise KeyError(f"Folder not found: {rel}")
    entries = []
    for e in os.scandir(d):
        if e.name.startswith(".") or e.name in HIDDEN_DIRS:
            continue
        try:
            is_dir = e.is_dir()
            st = e.stat()
        except OSError:
            continue
        entries.append({"name": e.name, "path": _rel(root, d / e.name), "dir": is_dir,
                        "size": None if is_dir else st.st_size})
    entries.sort(key=lambda x: (not x["dir"], x["name"].lower()))
    return entries


def read_file(wid: str, fid: str, rel: str) -> dict:
    root = _root(wid, fid)
    p = safe_path(root, rel)
    if not p.is_file():
        raise KeyError(f"File not found: {rel}")
    if p.stat().st_size > MAX_FILE_BYTES:
        raise ValueError(f"{p.name} is larger than 5 MB, which is too big to open here.")
    data = p.read_bytes()
    if b"\0" in data[:8000]:
        raise ValueError(f"{p.name} looks like a binary file.")
    bom = data.startswith(b"\xef\xbb\xbf")
    try:
        text = data.decode("utf-8-sig")
        encoding = "utf-8"
    except UnicodeDecodeError:
        text = data.decode("cp1252", errors="replace")
        encoding = "cp1252"
    eol = "\r\n" if "\r\n" in text else "\n"
    return {"content": text.replace("\r\n", "\n"), "mtime": _mtime(p), "path": _rel(root, p), "name": p.name,
            "eol": eol, "bom": bom, "encoding": encoding}


def write_file(wid: str, fid: str, rel: str, content: str, expected_mtime=None, overwrite=False,
               eol: str = "\n", bom: bool = False) -> dict:
    """Save a file. expected_mtime=None means 'create a new file' (unless overwrite=True)."""
    root = _root(wid, fid)
    p = safe_path(root, rel)
    if p == root or p.is_dir():
        raise ValueError("That path is a folder.")
    if p.exists() and not overwrite:
        if expected_mtime is None:
            raise Conflict(f"{p.name} already exists.")
        if _mtime(p) != str(expected_mtime):
            raise Conflict(f"{p.name} was changed on disk after it was opened.")
    text = str(content).replace("\r\n", "\n")
    if eol == "\r\n":
        text = text.replace("\n", "\r\n")
    data = (b"\xef\xbb\xbf" if bom else b"") + text.encode("utf-8")
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(p.name + ".jstmp")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, p)
    except PermissionError:
        tmp.unlink(missing_ok=True)
        p.write_bytes(data)  # the target may be open in an editor that blocks replacing it
    return {"mtime": _mtime(p), "path": _rel(root, p), "name": p.name}


def _check_name(name) -> str:
    name = str(name or "").strip()
    if not name or name in (".", "..") or re.search(r'[\\/:*?"<>|]', name):
        raise ValueError('Names can\'t be empty or contain \\ / : * ? " < > |')
    return name


def create_entry(wid: str, fid: str, parent: str, name, kind: str = "file") -> dict:
    root = _root(wid, fid)
    p = safe_path(root, f"{parent}/{_check_name(name)}" if parent else _check_name(name))
    if p.exists():
        raise ValueError(f"{p.name} already exists.")
    if kind == "dir":
        p.mkdir(parents=True)
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"")
    return {"path": _rel(root, p), "name": p.name, "dir": kind == "dir"}


def rename_entry(wid: str, fid: str, rel: str, new_name) -> dict:
    root = _root(wid, fid)
    p = safe_path(root, rel)
    if p == root or not p.exists():
        raise KeyError(f"Not found: {rel}")
    target = p.parent / _check_name(new_name)  # not resolve(): Windows would return the old casing
    safe_path(root, _rel(root, target))
    if target.exists() and not os.path.samefile(p, target):  # samefile allows case-only renames on Windows
        raise ValueError(f"{target.name} already exists.")
    os.rename(p, target)
    return {"path": _rel(root, target), "name": target.name}


def delete_entry(wid: str, fid: str, rel: str) -> None:
    root = _root(wid, fid)
    p = safe_path(root, rel)
    if p == root or not p.exists():
        raise KeyError(f"Not found: {rel}")
    if p.is_dir():
        if any(p.iterdir()):
            raise ValueError("Only empty folders can be deleted here.")
        p.rmdir()
    else:
        p.unlink()


# --------------------------------------------------------------------------- migration

def migrate() -> dict:
    """Move ~/.jet_spark to ~/.jetspark and convert the old single-workspace layout.

    Returns {"fresh_workspace": wid or None, "notes": [...]}. If fresh_workspace is set,
    a new Default workspace was created with nothing to import, and the caller adds the demo.
    """
    notes = []
    if not _ENV_HOME and LEGACY_HOME.is_dir():
        if not HOME.exists():
            try:
                os.replace(LEGACY_HOME, HOME)
                notes.append(f"Moved {LEGACY_HOME} to {HOME}")
            except OSError:
                shutil.copytree(LEGACY_HOME, HOME)
                notes.append(f"Copied {LEGACY_HOME} to {HOME}. The old folder was in use; delete it when you like.")
        else:
            notes.append(f"Both {LEGACY_HOME} and {HOME} exist. Using {HOME}; the old folder was left alone.")
    HOME.mkdir(parents=True, exist_ok=True)
    if REGISTRY.exists():
        return {"fresh_workspace": None, "notes": notes}

    old_conns, old_hist = HOME / "connections.json", HOME / "history.json"
    had_legacy = old_conns.exists() or old_hist.exists()
    w = create("Default")
    d = WS_ROOT / get(w["id"])["dir"]
    if old_conns.exists():
        conns = read_json(old_conns, [])
        for c in conns:  # the demo database moved along with the folder
            db_path = c.get("database") or ""
            if c.get("type") == "sqlite" and db_path.startswith(str(LEGACY_HOME)):
                c["database"] = str(HOME) + db_path[len(str(LEGACY_HOME)):]
        write_json(d / "connections.json", conns)
        old_conns.unlink()
    if old_hist.exists():
        os.replace(old_hist, d / "history.json")
    if had_legacy:
        notes.append(f"Existing data sources and history moved into the '{w['name']}' workspace.")
    return {"fresh_workspace": None if had_legacy else w["id"], "notes": notes}
