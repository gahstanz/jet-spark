"""Import data sources from DBeaver projects, including SSH tunnels and jump hosts.

Projects come from a project export (.dbp: File > Export > DBeaver > Project), which is a zip of
projects/<Project>/.dbeaver/..., or from DBeaver's own workspace folder on this PC.

DBeaver keeps, per project:
  <workspace>/<Project>/.dbeaver/data-sources*.json     connections, folders, SSH settings
  <workspace>/<Project>/.dbeaver/credentials-config.json users and passwords, AES-encrypted with
                                                         DBeaver's built-in key (unless the user set a
                                                         master password, which isn't supported here)
Listing connections never sends secrets to the browser. Credentials are decrypted only during import.
"""
from __future__ import annotations

import io
import json
import os
import re
import secrets
import sys
import threading
import zipfile
from collections import OrderedDict
from pathlib import Path

import db

# DBeaver's default credentials key (public, built into DBeaver; it's obfuscation, not protection).
_KEY = bytes.fromhex("babb4a9f774ab853c96c2d653dfe544a")

# DBeaver driver id -> Jet Spark type
DRIVER_TYPES = {
    "postgres-jdbc": "postgresql", "postgresql": "postgresql", "greenplum": "postgresql", "redshift": "postgresql",
    "mysql8": "mysql", "mysql5": "mysql", "mysql": "mysql", "mariadb": "mysql", "mariaDB": "mysql",
    "sqlite_jdbc": "sqlite", "sqlite": "sqlite",
    "mssql_jdbc_ms_new": "mssql", "mssql_jdbc_ms": "mssql", "jtds_sql_server": "mssql", "sqlserver": "mssql",
}
PROVIDER_TYPES = {"postgresql": "postgresql", "mysql": "mysql", "sqlite": "sqlite", "mssql": "mssql", "sqlserver": "mssql"}
TYPE_COLORS = {"prod": "#e05555", "test": "#e0a030", "qa": "#e0a030"}  # like DBeaver's production/test colours
AUTH = {"AGENT": "agent", "PASSWORD": "password", "PUBLIC_KEY": "key"}


def default_workspace() -> Path:
    if sys.platform == "win32":
        return Path(os.environ.get("APPDATA", Path.home())) / "DBeaverData" / "workspace6"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "DBeaverData" / "workspace6"
    return Path.home() / ".local" / "share" / "DBeaverData" / "workspace6"


class _Project:
    """The files Jet Spark reads from one DBeaver project's .dbeaver folder."""

    def __init__(self, name: str, files: dict):
        self.name = name
        self.files = files  # file name -> bytes


def _wanted(name: str) -> bool:
    return name == "credentials-config.json" or bool(re.fullmatch(r"data-sources.*\.json", name))


def _folder_projects(workspace: Path) -> list:
    if not workspace.is_dir():
        raise ValueError(f"DBeaver workspace not found: {workspace}")
    out = []
    for p in sorted(p for p in workspace.iterdir() if (p / ".dbeaver").is_dir()):
        files = {f.name: f.read_bytes() for f in (p / ".dbeaver").iterdir() if f.is_file() and _wanted(f.name)}
        out.append(_Project(p.name, files))
    return out


_DBP_ENTRY = re.compile(r"projects/([^/]+)/\.dbeaver/([^/]+)")
MAX_DBP_BYTES = 200 * 1024 * 1024
_MAX_ENTRY_BYTES = 50 * 1024 * 1024


def _dbp_projects(data: bytes) -> list:
    """Read the projects in a .dbp export, in memory. Only the .dbeaver JSON files are read."""
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ValueError("This isn't a DBeaver project export: a .dbp file is a zip archive.") from None
    projects = {}
    with z:
        for info in z.infolist():
            m = _DBP_ENTRY.fullmatch(info.filename)
            if not m or not _wanted(m.group(2)):
                continue
            if info.file_size > _MAX_ENTRY_BYTES:
                raise ValueError(f"{info.filename} in the export is too large.")
            projects.setdefault(m.group(1), {})[m.group(2)] = z.read(info)
    if not any(any(n.startswith("data-sources") for n in f) for f in projects.values()):
        raise ValueError("No DBeaver connections found in this file. In DBeaver, use "
                         "File > Export > DBeaver > Project to create a .dbp export.")
    return [_Project(name, files) for name, files in sorted(projects.items())]


# Uploaded .dbp exports, kept in memory (never written to disk) while the import dialog uses them.
_archives: "OrderedDict[str, tuple]" = OrderedDict()
_archives_lock = threading.Lock()


def load_archive(data: bytes, filename: str) -> str:
    """Parse an uploaded .dbp and return a token for scan() and import_connections()."""
    if len(data) > MAX_DBP_BYTES:
        raise ValueError("That file is too large to be a DBeaver project export.")
    projects = _dbp_projects(data)
    token = secrets.token_urlsafe(12)
    with _archives_lock:
        _archives[token] = (filename, projects)
        while len(_archives) > 3:
            _archives.popitem(last=False)
    return token


def _source(path: str | None, archive: str | None) -> tuple:
    """(label, projects) for an uploaded archive token, or a workspace folder (default: DBeaver's)."""
    if archive:
        with _archives_lock:
            found = _archives.get(archive)
        if not found:
            raise ValueError("The chosen .dbp file is no longer loaded. Choose it again.")
        return found
    ws_path = Path(path) if path else default_workspace()
    return str(ws_path), _folder_projects(ws_path)


def _decrypt_credentials(project: _Project) -> dict:
    raw = project.files.get("credentials-config.json")
    if not raw:
        return {}
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    try:
        dec = Cipher(algorithms.AES(_KEY), modes.CBC(raw[:16])).decryptor()
        plain = dec.update(raw[16:]) + dec.finalize()
        return json.loads(plain[:-plain[-1]].decode("utf-8"))
    except Exception as e:
        raise ValueError(f"Couldn't read DBeaver's saved credentials for {project.name} "
                         f"(is a DBeaver master password set?): {e}") from e


def _data_sources(project: _Project):
    """Yield (connection id, connection, folder path) from every data-sources*.json in the project."""
    for name in sorted(n for n in project.files if n.startswith("data-sources")):
        d = json.loads(project.files[name].decode("utf-8"))
        folders = d.get("folders") or {}

        def path_of(name, depth=0):
            parent = (folders.get(name) or {}).get("parent")
            return f"{path_of(parent, depth + 1)}/{name}" if parent and depth < 20 else name

        for cid, c in (d.get("connections") or {}).items():
            yield cid, c, path_of(c["folder"]) if c.get("folder") else ""


def _kind(c: dict) -> tuple:
    """Return (Jet Spark type, reason it can't be imported or None)."""
    t = DRIVER_TYPES.get(c.get("driver")) or PROVIDER_TYPES.get(c.get("provider"))
    if not t:
        return None, f"{c.get('driver') or c.get('provider')} isn't supported"
    return t, None


def _ssh_props(c: dict) -> dict | None:
    h = ((c.get("configuration") or {}).get("handlers") or {}).get("ssh_tunnel")
    return h.get("properties") or {} if h and h.get("enabled") else None


def _jump_indexes(props: dict) -> list:
    idx = sorted({int(k[len("jumpServer"):].split(".")[0]) for k in props
                  if k.startswith("jumpServer") and k[len("jumpServer"):].split(".")[0].isdigit()})
    return [i for i in idx if props.get(f"jumpServer{i}.enabled", True) and props.get(f"jumpServer{i}.host")]


def _port(v) -> str:
    try:
        return str(int(float(v))) if v not in (None, "") else ""
    except (TypeError, ValueError):
        return str(v)


def scan(wid: str, workspace: str | None = None, archive: str | None = None) -> dict:
    """List DBeaver connections for the picker. No secrets are returned."""
    label, projects = _source(workspace, archive)
    existing = {c.get("source"): c for c in db.list_connections(wid) if c.get("source")}
    out = []
    for project in projects:
        for cid, c, folder in _data_sources(project):
            cfg = c.get("configuration") or {}
            kind, reason = _kind(c)
            ssh = _ssh_props(c)
            source = f"dbeaver:{project.name}/{cid}"
            out.append({
                "project": project.name, "id": cid, "name": c.get("name") or cid, "folder": folder,
                "kind": kind, "unsupported": reason, "type": cfg.get("type") or "",
                "host": cfg.get("host") or "", "port": _port(cfg.get("port")), "database": cfg.get("database") or "",
                "ssh": bool(ssh), "jumps": len(_jump_indexes(ssh)) if ssh else 0,
                "ssh_host": (ssh or {}).get("host") or "",
                "existing": existing.get(source, {}).get("id"),
            })
    return {"workspace": label, "archive": archive, "connections": out}


def _options(kind: str, props: dict) -> str:
    """Translate the JDBC driver properties that have a libpq/driver equivalent."""
    opts = {}
    if kind == "postgresql":
        if props.get("connectTimeout") or props.get("loginTimeout"):
            opts["connect_timeout"] = str(props.get("connectTimeout") or props.get("loginTimeout"))
        if props.get("sslmode"):
            opts["sslmode"] = props["sslmode"]
        elif str(props.get("ssl", "")).lower() == "true":
            opts["sslmode"] = "require"
        if props.get("ApplicationName"):
            opts["application_name"] = props["ApplicationName"]
    return "&".join(f"{k}={v}" for k, v in opts.items())


def _hop(host, port, auth_type, user, password, key_path, hop_id) -> dict:
    auth = AUTH.get(str(auth_type or "AGENT").upper(), "agent")
    hop = {"id": hop_id, "host": str(host or ""), "port": _port(port), "user": str(user or ""), "auth": auth,
           "key_path": str(key_path or ""), "password": "", "passphrase": ""}
    if auth == "password":
        hop["password"] = password or ""
    elif auth == "key":
        hop["passphrase"] = password or ""  # DBeaver stores the key passphrase as the hop's password
    return hop


def _convert(project: _Project, cid: str, c: dict, folder: str, creds: dict, with_credentials: bool, keep_folders: bool) -> dict:
    cfg = c.get("configuration") or {}
    kind, reason = _kind(c)
    if reason:
        raise ValueError(reason)
    secrets = creds.get(cid, {}) if with_credentials else {}
    login = secrets.get("#connection") or {}
    out = {"name": c.get("name") or cid, "type": kind, "host": cfg.get("host") or "",
           "port": _port(cfg.get("port")), "database": cfg.get("database") or "",
           "username": login.get("user") or cfg.get("user") or "",
           "password": login.get("password") or "",
           "options": _options(kind, cfg.get("properties") or {}),
           "color": TYPE_COLORS.get(cfg.get("type") or "", ""),
           "folder": folder if keep_folders else "",
           "source": f"dbeaver:{project.name}/{cid}"}
    if kind == "sqlite":
        out["database"] = cfg.get("database") or cfg.get("url", "").replace("jdbc:sqlite:", "")
    props = _ssh_props(c)
    if props is not None:
        tun = secrets.get("network/ssh_tunnel") or {}
        jumps = [_hop(props.get(f"jumpServer{i}.host"), props.get(f"jumpServer{i}.port"),
                      props.get(f"jumpServer{i}.authType"),
                      props.get(f"jumpServer{i}.name") or tun.get(f"jumpServer{i}.user"),
                      tun.get(f"jumpServer{i}.password"), props.get(f"jumpServer{i}.keyPath"), f"j{i}")
                 for i in _jump_indexes(props)]
        out["ssh"] = {
            "enabled": True, "implementation": "auto",
            # DBeaver's local port is for other tools to share the tunnel; Jet Spark picks a free one.
            "local_port": "",
            "remote_host": (props.get("remoteHost") or "").strip(),
            "trust_unknown": bool(props.get("bypassHostVerification")),
            "server": _hop(props.get("host"), props.get("port"), props.get("authType"),
                           tun.get("user") or props.get("user"), tun.get("password"), props.get("keyPath"), "server"),
            "jumps": jumps,
        }
    return out


def import_connections(wid: str, items: list, workspace: str | None = None, with_credentials: bool = True,
                       keep_folders: bool = True, archive: str | None = None) -> dict:
    """Import the selected [{project, id}] connections into workspace wid.
    Connections imported before (same DBeaver project and id) are updated in place."""
    _, projects = _source(workspace, archive)
    wanted = {(i["project"], i["id"]) for i in items}
    existing = {c.get("source"): c["id"] for c in db.list_connections(wid) if c.get("source")}
    result = {"imported": 0, "updated": 0, "failed": []}
    for project in projects:
        if not any(p == project.name for p, _ in wanted):
            continue
        creds = _decrypt_credentials(project) if with_credentials else {}
        for cid, c, folder in _data_sources(project):
            if (project.name, cid) not in wanted:
                continue
            try:
                cfg = _convert(project, cid, c, folder, creds, with_credentials, keep_folders)
                target = existing.get(cfg["source"])
                if target and not with_credentials:
                    # Without DBeaver's credentials file there are no users or passwords to import,
                    # so keep the ones already stored (hops are matched by their stable ids).
                    old = db.get_connection(wid, target)
                    old_hops = {h.get("id"): h for h in [*(old.get("ssh") or {}).get("jumps", []),
                                                         (old.get("ssh") or {}).get("server") or {}]}
                    cfg["password"] = None
                    cfg["username"] = cfg["username"] or old.get("username", "")
                    for hop in [cfg.get("ssh", {}).get("server") or {}, *cfg.get("ssh", {}).get("jumps", [])]:
                        hop["password"] = hop["passphrase"] = None
                        hop["user"] = hop["user"] or (old_hops.get(hop["id"]) or {}).get("user", "")
                db.save_connection(wid, cfg, target)
                result["updated" if target else "imported"] += 1
            except Exception as e:
                result["failed"].append({"name": c.get("name") or cid, "error": db.error_text(e)})
    return result
