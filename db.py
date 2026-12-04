"""Database layer for Jet Spark.

Covers saved data sources (per workspace), SQLAlchemy engines, per-console sessions (so temp
tables, SET commands and BEGIN/COMMIT persist between runs),
SQL execution, schema introspection and editing table data.
"""
from __future__ import annotations

import datetime as dt
import decimal
import json
import logging
import math
import re
import threading
import time
import uuid
from pathlib import Path

import tunnel as sshtunnel
import vault
import workspaces as ws
from urllib.parse import parse_qsl, unquote

from sqlalchemy import MetaData, Table, and_, create_engine, delete, func, insert, inspect, select, text, update
from sqlalchemy.engine import URL, make_url
from sqlalchemy.schema import CreateIndex, CreateTable

HISTORY_LIMIT = 1000
SESSION_IDLE_SECONDS = 30 * 60
# Send console SQL to the driver untouched. Without this, psycopg2 and pymysql
# see an empty parameter collection and treat every '%' as a placeholder.
RAW_SQL = {"no_parameters": True}

DRIVERS = {
    "postgresql": {"label": "PostgreSQL", "driver": "postgresql+psycopg2", "port": 5432, "pip": "psycopg2-binary"},
    "mysql": {"label": "MySQL / MariaDB", "driver": "mysql+pymysql", "port": 3306, "pip": "pymysql"},
    "sqlite": {"label": "SQLite", "driver": "sqlite", "port": None, "pip": None},
    "mssql": {"label": "SQL Server", "driver": "mssql+pyodbc", "port": 1433, "pip": "pyodbc",
              "options": "driver=ODBC Driver 18 for SQL Server&TrustServerCertificate=yes"},
    "custom": {"label": "Other (SQLAlchemy URL)", "driver": None, "port": None, "pip": None},
}

SYSTEM_SCHEMAS = {
    "postgresql": {"pg_catalog", "information_schema", "pg_toast"},
    "mysql": {"information_schema", "performance_schema", "mysql", "sys"},
    "mariadb": {"information_schema", "performance_schema", "mysql", "sys"},
    "mssql": {"INFORMATION_SCHEMA", "sys", "guest", "db_owner", "db_accessadmin", "db_securityadmin",
              "db_ddladmin", "db_backupoperator", "db_datareader", "db_datawriter",
              "db_denydatareader", "db_denydatawriter"},
    "oracle": {"SYS", "SYSTEM", "OUTLN", "XDB", "CTXSYS", "MDSYS", "DBSNMP", "APPQOSSYS", "AUDSYS"},
}

# folder: explorer folder path like "Clients/Acme"; source: where it was imported from, e.g. "dbeaver:<project>/<id>"
FIELDS = ("name", "type", "host", "port", "database", "username", "password", "options", "url", "color", "folder", "source")

_lock = threading.RLock()
log = logging.getLogger("jetspark.db")
_engines: dict = {}   # (wid, cid, database or "") -> Engine
_sessions: dict = {}  # (wid, ref, console_id) -> _Session
_tunnels: dict = {}   # (wid, cid) -> tunnel.Tunnel, shared by all of the data source's databases

# Data sources whose server holds several databases, each needing its own connection.
MULTI_DB_DIALECTS = {"postgresql", "mssql"}


def split_ref(ref: str) -> tuple:
    """A ref is a data source id, optionally in another of its server's databases: "cid" or
    "cid~<database>", where the database is URL-encoded twice (it arrives here decoded once)."""
    cid, sep, database = (ref or "").partition("~")
    return cid, (unquote(database) or None) if sep else None


# --------------------------------------------------------------------------- helpers

_read_json = ws.read_json
_write_json = ws.write_json


def error_text(exc: Exception) -> str:
    """Return the driver's message when there is one; it is clearer than SQLAlchemy's wrapper."""
    orig = getattr(exc, "orig", None)
    msg = str(orig if orig is not None else exc).strip()
    return msg or exc.__class__.__name__


def to_json_value(v):
    """Turn a database value into something JSON can carry without losing it."""
    if v is None or isinstance(v, (bool, str)):
        return v
    if isinstance(v, int):
        return v if abs(v) < 2 ** 53 else str(v)
    if isinstance(v, float):
        return v if math.isfinite(v) else str(v)
    if isinstance(v, (bytes, bytearray, memoryview)):
        b = bytes(v)
        return "0x" + b[:256].hex() + ("…" if len(b) > 256 else "")
    if isinstance(v, decimal.Decimal):
        return str(v)
    if isinstance(v, (dt.datetime, dt.date, dt.time)):
        return v.isoformat()
    if isinstance(v, (dict, list, tuple)):
        return json.dumps(v, default=str, ensure_ascii=False)
    return str(v)


def _type_str(t) -> str:
    try:
        return str(t)
    except Exception:
        return t.__class__.__name__


# --------------------------------------------------------------------------- data sources

HOP_SECRETS = ("password", "passphrase")
CONN_SECRETS = ("password", "url")  # a custom SQLAlchemy URL can contain the password


def _map_secrets(c: dict, fn) -> dict:
    """A copy of a saved data source with fn applied to every secret: passwords, URL, SSH secrets."""
    c = dict(c)
    for k in CONN_SECRETS:
        if c.get(k):
            c[k] = fn(c[k])
    ssh = c.get("ssh")
    if ssh:
        hop = lambda h: {**h, **{k: fn(h[k]) for k in HOP_SECRETS if h.get(k)}}
        c["ssh"] = {**ssh, "server": hop(ssh.get("server") or {}), "jumps": [hop(h) for h in ssh.get("jumps") or []]}
    return c


def _load_conns(wid: str) -> list:
    """Saved data sources with their secrets decrypted (connections.json stores them encrypted)."""
    return [_map_secrets(c, vault.decrypt) for c in _read_json(ws.conn_file(wid), [])]


def _store_conns(wid: str, conns: list) -> None:
    _write_json(ws.conn_file(wid), [_map_secrets(c, vault.encrypt) for c in conns])


def encrypt_saved_passwords() -> None:
    """At startup: encrypt passwords that older versions saved in plain text."""
    for w in ws.list_workspaces()["workspaces"]:
        try:
            with _lock:
                raw = _read_json(ws.conn_file(w["id"]), [])
                if any(_map_secrets(c, vault.encrypt) != c for c in raw):
                    _store_conns(w["id"], [_map_secrets(c, vault.decrypt) for c in raw])
                    log.info("Encrypted the saved passwords in workspace %s", w["name"])
        except Exception:
            log.exception("Couldn't encrypt the saved passwords in workspace %s", w.get("name"))


def _public_hop(h: dict) -> dict:
    d = {k: v for k, v in h.items() if k not in HOP_SECRETS}
    d["has_password"] = bool(h.get("password"))
    d["has_passphrase"] = bool(h.get("passphrase"))
    return d


def _public(c: dict) -> dict:
    """The data source as the browser sees it: secrets replaced by has_* flags."""
    d = {k: v for k, v in c.items() if k not in ("password", "ssh")}
    d["has_password"] = bool(c.get("password"))
    ssh = c.get("ssh") or {}
    d["ssh"] = {**{k: v for k, v in ssh.items() if k not in ("server", "jumps")},
                "server": _public_hop(ssh.get("server") or {}),
                "jumps": [_public_hop(h) for h in ssh.get("jumps") or []]}
    return d


def _norm_hop(h: dict, old: dict | None) -> dict:
    h = h or {}
    out = {"id": str(h.get("id") or uuid.uuid4().hex[:8]),
           "host": str(h.get("host") or "").strip(), "port": str(h.get("port") or "").strip(),
           "user": str(h.get("user") or "").strip(), "key_path": str(h.get("key_path") or "").strip(),
           "auth": h.get("auth") if h.get("auth") in sshtunnel.AUTH_TYPES else "agent"}
    if out["port"] and not out["port"].isdigit():
        raise ValueError(f"SSH port must be a number: {out['port']!r}")
    for k in HOP_SECRETS:  # null means "keep the stored secret"
        v = h.get(k)
        out[k] = (old or {}).get(k, "") if v is None else str(v)
    return out


def _norm_ssh(ssh: dict | None, old: dict | None) -> dict:
    ssh, old = ssh or {}, old or {}
    old_hops = {h.get("id"): h for h in (old.get("jumps") or []) + [old.get("server") or {}]}
    server = ssh.get("server") or {}
    impl = ssh.get("implementation")
    out = {"enabled": bool(ssh.get("enabled")), "trust_unknown": bool(ssh.get("trust_unknown")),
           "implementation": impl if impl in sshtunnel.IMPLEMENTATIONS else "auto",
           "remote_host": str(ssh.get("remote_host") or "").strip(),
           "local_port": str(ssh.get("local_port") or "").strip(),
           "server": _norm_hop(server, old_hops.get(server.get("id"))),
           "jumps": [_norm_hop(j, old_hops.get((j or {}).get("id"))) for j in ssh.get("jumps") or []]}
    if out["local_port"] and not out["local_port"].isdigit():
        raise ValueError("The local port must be a number.")
    if out["enabled"]:
        for hop in [out["server"], *out["jumps"]]:
            if not hop["host"]:
                raise ValueError("Every SSH host and jump host needs a host name (or ~/.ssh/config alias).")
    return out


def list_connections(wid: str) -> list:
    return [_public(c) for c in _load_conns(wid)]


def get_connection(wid: str, cid: str) -> dict:
    for c in _load_conns(wid):
        if c["id"] == cid:
            return c
    raise KeyError(f"Unknown data source: {cid}")


def _normalise(cfg: dict, existing: dict | None = None) -> dict:
    out = {}
    for k in FIELDS:
        v = cfg.get(k)
        out[k] = "" if v is None else (str(v) if k == "password" else str(v).strip())
    if cfg.get("password") is None and existing:
        out["password"] = existing.get("password", "")  # null means "keep the stored password"
    out["ssh"] = _norm_ssh(cfg.get("ssh"), (existing or {}).get("ssh"))
    if out["type"] not in DRIVERS:
        raise ValueError(f"Unsupported database type: {out['type']!r}")
    if out["type"] == "custom" and not out["url"]:
        raise ValueError("A SQLAlchemy URL is required for 'Other' data sources.")
    if out["type"] == "sqlite" and not out["database"]:
        raise ValueError("Enter the path of the SQLite database file.")
    out["folder"] = "/".join(p.strip() for p in out["folder"].replace("\\", "/").split("/") if p.strip())
    if not out["name"]:
        out["name"] = Path(out["database"]).name if out["type"] == "sqlite" else (
            out["database"] or out["host"] or DRIVERS[out["type"]]["label"])
    return out


def save_connection(wid: str, cfg: dict, cid: str | None = None) -> dict:
    with _lock:
        conns = _load_conns(wid)
        if cid:
            idx = next((i for i, c in enumerate(conns) if c["id"] == cid), None)
            if idx is None:
                raise KeyError(f"Unknown data source: {cid}")
            new = _normalise(cfg, conns[idx])
            new["id"] = cid
            conns[idx] = new
            dispose_engine(wid, cid)
        else:
            new = _normalise(cfg)
            new["id"] = uuid.uuid4().hex[:12]
            conns.append(new)
        _store_conns(wid, conns)
        return _public(new)


def delete_connection(wid: str, cid: str) -> None:
    with _lock:
        conns = [c for c in _load_conns(wid) if c["id"] != cid]
        _store_conns(wid, conns)
        dispose_engine(wid, cid)


def copy_connection(wid: str, cid: str, target_wid: str) -> dict:
    """Copy a data source, including its password, into another workspace."""
    src = dict(get_connection(wid, cid))
    ws.get(target_wid)
    if target_wid == wid:
        src["name"] = f"{src['name']} copy"
    return save_connection(target_wid, src)


DEFAULT_PORTS = {"postgresql": 5432, "mysql": 3306, "mariadb": 3306, "mssql": 1433, "oracle": 1521}


def build_url(cfg: dict):
    kind = cfg["type"]
    if kind == "custom":
        return make_url(cfg["url"])
    if kind == "sqlite":
        return URL.create("sqlite", database=cfg["database"])
    options = cfg.get("options") or ""
    return URL.create(
        DRIVERS[kind]["driver"],
        username=cfg.get("username") or None,
        password=cfg.get("password") or None,
        host=cfg.get("host") or "localhost",
        port=int(cfg["port"]) if cfg.get("port") else DRIVERS[kind]["port"],
        database=cfg.get("database") or None,
        query=dict(parse_qsl(options)),
    )


def uses_ssh(cfg: dict) -> bool:
    return bool((cfg.get("ssh") or {}).get("enabled")) and cfg["type"] != "sqlite"


def _open_tunnel(cfg: dict):
    """Start the SSH tunnel for cfg, if it has one. Returns (url pointing at the tunnel, tunnel)."""
    url = build_url(cfg)
    if not uses_ssh(cfg):
        return url, None
    port = url.port or DEFAULT_PORTS.get(url.get_backend_name())
    if not port:
        raise ValueError("Set the database port explicitly to use an SSH tunnel.")
    try:
        tun = sshtunnel.open_tunnel(cfg["ssh"], url.host or "localhost", port)
    except sshtunnel.TunnelError:
        raise
    except Exception as e:
        raise sshtunnel.TunnelError(f"SSH tunnel failed: {e}") from e
    return url.set(host="127.0.0.1", port=tun.local_port), tun


def _make_engine(cfg: dict, url=None):
    kwargs = {"pool_pre_ping": True}
    if cfg["type"] == "sqlite":
        kwargs["connect_args"] = {"check_same_thread": False}
    try:
        return create_engine(url if url is not None else build_url(cfg), **kwargs)
    except (ImportError, Exception) as e:  # missing DBAPI drivers surface here
        hint = DRIVERS.get(cfg["type"], {}).get("pip")
        msg = error_text(e)
        if hint and ("module" in msg.lower() or isinstance(e, ImportError)):
            msg += f"  (install the driver with: pip install {hint})"
        raise RuntimeError(msg) from e


def engine_for(wid: str, ref: str):
    """The engine for a data source (ref "cid"), or for another database on its server ("cid~db").
    All of a data source's databases share its SSH tunnel."""
    cid, database = split_ref(ref)
    key = (wid, cid, database or "")
    with _lock:
        eng = _engines.get(key)
        if eng is None:
            cfg = get_connection(wid, cid)
            if database and cfg["type"] in ("sqlite", "mysql"):
                raise ValueError("This data source doesn't have separate databases.")
            url = build_url(cfg)
            if database:
                url = url.set(database=database)
            tun, new_tunnel = _tunnels.get((wid, cid)), False
            if uses_ssh(cfg):
                if tun is None or tun.closed:
                    _, tun = _open_tunnel(cfg)
                    _tunnels[(wid, cid)], new_tunnel = tun, True
                url = url.set(host="127.0.0.1", port=tun.local_port)
            try:
                eng = _make_engine(cfg, url)
            except Exception:
                if new_tunnel:
                    _tunnels.pop((wid, cid), None)
                    tun.close()
                raise
            _engines[key] = eng
        return eng


def databases(wid: str, cid: str) -> dict:
    """The databases on the data source's server that the user can connect to (PostgreSQL, SQL Server).
    current is the data source's own database."""
    eng = engine_for(wid, cid)
    if eng.dialect.name not in MULTI_DB_DIALECTS:
        return {"current": None, "databases": []}
    with eng.connect() as conn:
        if eng.dialect.name == "postgresql":
            current = conn.exec_driver_sql("select current_database()").scalar()
            sql = "select datname from pg_database where datallowconn and not datistemplate order by datname"
        else:
            current = conn.exec_driver_sql("select db_name()").scalar()
            sql = "select name from sys.databases where has_dbaccess(name) = 1 order by name"
        try:
            names = [r[0] for r in conn.exec_driver_sql(sql)]
        except Exception:  # no permission to list them: show just the data source's own
            names = []
    if current not in names:
        names.insert(0, current)
    return {"current": current, "databases": names}


def tunnel_note(wid: str, ref: str) -> str:
    """The tunnel's most recent forwarding error, which explains otherwise vague driver errors."""
    tun = _tunnels.get((wid, split_ref(ref)[0]))
    return f"\n{tun.last_error}" if tun and tun.last_error else ""


def dispose_engine(wid: str, ref: str) -> None:
    """Disconnect: for "cid", every database of the data source and its tunnel; for "cid~db", that database."""
    cid, database = split_ref(ref)
    with _lock:
        if database:
            sessions = [k for k in _sessions if k[0] == wid and k[1] == ref]
            engines = [(wid, cid, database)]
            tun = None
        else:
            sessions = [k for k in _sessions if k[0] == wid and split_ref(k[1])[0] == cid]
            engines = [k for k in _engines if k[:2] == (wid, cid)]
            tun = _tunnels.pop((wid, cid), None)
        for key in sessions:
            _close_session(key)
        engs = [e for e in (_engines.pop(k, None) for k in engines) if e is not None]
    for eng in engs:
        eng.dispose()
    if tun is not None:
        tun.close()


def connection_status(wid: str) -> dict:
    """{cid: True} for data sources holding at least one live connection (idle in the pool or in use).
    An engine whose connection attempts failed has none, so it doesn't count as connected."""
    with _lock:
        engines = [(k[1], e) for k, e in _engines.items() if k[0] == wid]
    out = {}
    for cid, eng in engines:  # a data source is connected if any of its databases is
        try:
            live = eng.pool.checkedin() + eng.pool.checkedout() > 0
        except Exception:  # a pool type without counters
            live = True
        if live:
            out[cid] = True
    return out


def dispose_workspace(wid: str) -> None:
    with _lock:
        cids = {split_ref(k[1])[0] for k in list(_engines) + list(_sessions) if k[0] == wid}
    for cid in cids:
        dispose_engine(wid, cid)


def test_connection(wid: str, cfg: dict) -> dict:
    existing = get_connection(wid, cfg["id"]) if cfg.get("id") else None
    norm = _normalise(cfg, existing)
    t0 = time.perf_counter()
    url, tun = _open_tunnel(norm)
    eng = None
    try:
        eng = _make_engine(norm, url)
        try:
            with eng.connect():
                pass
        except Exception as e:
            if tun and tun.last_error:
                raise RuntimeError(f"{error_text(e)}\n{tun.last_error}") from e
            raise
        ms = round((time.perf_counter() - t0) * 1000)
        v = eng.dialect.server_version_info
        return {"ok": True, "dialect": eng.dialect.name, "ms": ms,
                "version": ".".join(str(p) for p in v) if v else "",
                "route": tun.route if tun else ""}
    finally:
        if eng is not None:
            eng.dispose()
        if tun:
            tun.close()


# --------------------------------------------------------------------------- console sessions

class _Session:
    def __init__(self, conn, autocommit: bool, manual: bool):
        self.conn = conn
        self.autocommit = autocommit  # the driver commits each statement itself
        self.manual = manual          # manual commit mode: changes wait for end_transaction()
        self.pending = 0              # statements in the open transaction that may have changed data
        self.dbapi = conn.connection.dbapi_connection
        self.lock = threading.Lock()
        self.schema = None
        self.last_used = time.time()


def _close_session(key) -> None:
    s = _sessions.pop(key, None)
    if s is not None:
        try:
            s.conn.close()
        except Exception:
            pass


def _sweep_sessions() -> None:
    now = time.time()
    for key, s in list(_sessions.items()):
        # Never close a session holding uncommitted changes: that would silently roll them back.
        if now - s.last_used > SESSION_IDLE_SECONDS and not s.lock.locked() and not s.pending:
            _close_session(key)


def _get_session(wid: str, cid: str, console_id: str, manual: bool = False) -> _Session:
    key = (wid, cid, console_id)
    with _lock:
        _sweep_sessions()
        s = _sessions.get(key)
        if s is not None and (s.conn.closed or s.conn.invalidated):
            _close_session(key)
            s = None
        if s is not None and s.manual != manual:  # the commit mode changed: start a new session
            if s.lock.locked():
                raise ValueError("This console is still running a query.")
            if s.pending:
                raise ValueError("Commit or roll back the open transaction before switching to auto-commit.")
            _close_session(key)
            s = None
        if s is None:
            conn = engine_for(wid, cid).connect()
            autocommit = False
            if not manual:
                try:
                    conn.execution_options(isolation_level="AUTOCOMMIT")
                    autocommit = True
                except Exception:
                    pass
            s = _sessions[key] = _Session(conn, autocommit, manual)
        s.last_used = time.time()
        return s


def close_session(wid: str, cid: str, console_id: str) -> None:
    with _lock:
        s = _sessions.get((wid, cid, console_id))
        if s is not None and s.lock.locked():
            raise ValueError("A query is still running in this console; cancel it first.")
        _close_session((wid, cid, console_id))


def session_state(wid: str, cid: str, console_id: str) -> dict:
    """open: in manual mode and inside a transaction. pending: statements that may have changed data."""
    s = _sessions.get((wid, cid, console_id))
    if s is None:
        return {"open": False, "pending": 0}
    return {"open": bool(s.manual and s.conn.in_transaction()), "pending": s.pending}


def end_transaction(wid: str, cid: str, console_id: str, commit: bool) -> dict:
    """Commit or roll back the console's open transaction (manual commit mode)."""
    s = _sessions.get((wid, cid, console_id))
    if s is None:
        raise ValueError("There's no open transaction (the session was closed).")
    if not s.lock.acquire(blocking=False):
        raise ValueError("This console is still running a query.")
    try:
        (s.conn.commit if commit else s.conn.rollback)()
        s.pending = 0
    except Exception as e:
        if s.conn.invalidated:
            with _lock:
                _close_session((wid, cid, console_id))
            raise ValueError(f"The connection was lost, so the transaction was rolled back: {error_text(e)}") from e
        raise
    finally:
        s.lock.release()
    return session_state(wid, cid, console_id)


# Statements that only read. Anything else run in manual commit mode counts as a pending change.
_READ_ONLY = {"select", "show", "explain", "describe", "desc", "pragma", "values", "table", "with", "set", "use"}
_WRITE_WORDS = re.compile(r"\b(insert|update|delete|merge|create|alter|drop|truncate)\b", re.I)
_TXN_END = re.compile(r"^(commit|end|rollback|abort)(\s+(work|transaction|tran))?\s*;?\s*$", re.I)
_TXN_BEGIN = re.compile(r"^(begin|start\s+transaction)(\s+(work|transaction|tran))?\s*;?\s*$", re.I)


def _strip_leading_comments(sql: str) -> str:
    while True:
        sql = sql.lstrip()
        if sql.startswith("--"):
            nl = sql.find("\n")
            sql = "" if nl < 0 else sql[nl + 1:]
        elif sql.startswith("/*"):
            end = sql.find("*/")
            sql = "" if end < 0 else sql[end + 2:]
        else:
            return sql


def _may_write(sql: str) -> bool:
    words = sql.split(None, 1)
    first = words[0].lower() if words else ""
    if first not in _READ_ONLY:
        return True
    # WITH ... DELETE and EXPLAIN ANALYZE UPDATE change data too
    return first in ("with", "explain") and bool(_WRITE_WORDS.search(sql))


def cancel(wid: str, cid: str, console_id: str) -> None:
    s = _sessions.get((wid, cid, console_id))
    if s is None or not s.lock.locked():
        raise ValueError("Nothing is running in this console.")
    d = s.dbapi
    if hasattr(d, "cancel"):        # psycopg2 / psycopg
        d.cancel()
    elif hasattr(d, "interrupt"):   # sqlite3
        d.interrupt()
    else:
        raise ValueError("This database driver does not support cancelling queries.")


def _set_schema(conn, schema: str) -> None:
    d = conn.dialect.name
    q = conn.dialect.identifier_preparer.quote_identifier(schema)
    if d == "postgresql":
        sql = f"SET search_path TO {q}" + (", public" if schema != "public" else "")
    elif d in ("mysql", "mariadb"):
        sql = f"USE {q}"
    elif d == "oracle":
        sql = f"ALTER SESSION SET CURRENT_SCHEMA = {q}"
    else:
        return
    conn.exec_driver_sql(sql, execution_options=RAW_SQL)


def run_statements(wid: str, cid: str, console_id: str, statements: list, max_rows: int = 500,
                   schema: str | None = None, manual: bool = False) -> list:
    s = _get_session(wid, cid, console_id, manual)
    if not s.lock.acquire(blocking=False):
        raise ValueError("This console is still running a query.")
    results, history = [], []
    try:
        conn = s.conn
        if schema and schema != s.schema:
            try:
                _set_schema(conn, schema)
                s.schema = schema
            except Exception as e:
                raise ValueError(f"Could not switch to schema {schema!r}: {error_text(e)}") from e
        for sql in statements:
            sql = (sql or "").strip()
            if not sql:
                continue
            entry = {"sql": sql}
            t0 = time.perf_counter()
            code = _strip_leading_comments(sql)
            try:
                if s.manual and _TXN_END.match(code):
                    # A typed COMMIT/ROLLBACK: end the transaction through SQLAlchemy so its state stays right.
                    committed = code.split()[0].lower() in ("commit", "end")
                    (conn.commit if committed else conn.rollback)()
                    s.pending = 0
                    entry["note"] = "Committed." if committed else "Rolled back."
                elif s.manual and _TXN_BEGIN.match(code):
                    entry["note"] = ("Manual commit mode already runs in a transaction. "
                                     "Commit or roll back when you're done.")
                else:
                    res = conn.exec_driver_sql(sql, execution_options=RAW_SQL)
                    if s.manual and _may_write(code):
                        s.pending += 1
                    if res.returns_rows:
                        cols = list(res.keys())
                        rows = res.fetchmany(max_rows + 1)
                        res.close()
                        entry.update(columns=cols, truncated=len(rows) > max_rows,
                                     rows=[[to_json_value(v) for v in r] for r in rows[:max_rows]])
                    else:
                        entry["rowcount"] = res.rowcount
                        res.close()
                    if not s.autocommit and not s.manual:
                        conn.commit()
                entry["ok"] = True
            except Exception as e:
                entry.update(ok=False, error=error_text(e) + tunnel_note(wid, cid))
                if getattr(e, "connection_invalidated", False) or conn.invalidated:
                    entry["error"] += "\n(The connection was lost; it will reconnect on the next run.)"
                    if s.pending:
                        entry["error"] += "\n(Uncommitted changes in this console's transaction were lost.)"
                    with _lock:
                        _close_session((wid, cid, console_id))
                elif s.manual and s.pending:
                    # Keep the transaction: the user decides whether to roll back their earlier changes.
                    if conn.dialect.name == "postgresql":
                        entry["error"] += ("\n(PostgreSQL won't run anything else in this transaction now. "
                                           "Roll back to continue.)")
                elif s.manual or not s.autocommit:  # nothing uncommitted to lose
                    try:
                        conn.rollback()
                    except Exception:
                        pass
            entry["ms"] = round((time.perf_counter() - t0) * 1000, 1)
            results.append(entry)
            history.append({"ts": time.time(), "cid": cid, "sql": sql, "ok": entry["ok"], "ms": entry["ms"]})
            if not entry["ok"]:
                break
    finally:
        s.last_used = time.time()
        s.lock.release()
        _add_history(wid, history)
    return results


# --------------------------------------------------------------------------- history

def _add_history(wid: str, entries: list) -> None:
    if not entries:
        return
    with _lock:
        path = ws.history_file(wid)
        hist = _read_json(path, [])
        hist.extend(entries)
        _write_json(path, hist[-HISTORY_LIMIT:])


def get_history(wid: str) -> list:
    return list(reversed(_read_json(ws.history_file(wid), [])))


def clear_history(wid: str) -> None:
    with _lock:
        _write_json(ws.history_file(wid), [])


# --------------------------------------------------------------------------- introspection

def schemas(wid: str, cid: str) -> dict:
    eng = engine_for(wid, cid)
    insp = inspect(eng)
    default = insp.default_schema_name
    system = SYSTEM_SCHEMAS.get(eng.dialect.name, set())
    out = []
    for n in insp.get_schema_names():
        is_sys = n in system or n.startswith(("pg_temp", "pg_toast_temp"))
        out.append({"name": n, "system": is_sys, "default": n == default})
    out.sort(key=lambda x: (not x["default"], x["system"], x["name"].lower()))
    v = eng.dialect.server_version_info
    return {"default": default, "dialect": eng.dialect.name, "schemas": out,
            "version": ".".join(str(p) for p in v) if v else ""}


def objects(wid: str, cid: str, schema: str) -> dict:
    insp = inspect(engine_for(wid, cid))
    out = {"tables": sorted(insp.get_table_names(schema=schema), key=str.lower),
           "views": sorted(insp.get_view_names(schema=schema), key=str.lower)}
    for key, fn in (("materialized_views", "get_materialized_view_names"), ("sequences", "get_sequence_names")):
        try:
            out[key] = sorted(getattr(insp, fn)(schema=schema), key=str.lower)
        except Exception:
            out[key] = []
    return out


def table_info(wid: str, cid: str, schema: str, name: str, kind: str = "table") -> dict:
    eng = engine_for(wid, cid)
    insp = inspect(eng)
    cols = [{"name": c["name"], "type": _type_str(c["type"]), "nullable": c.get("nullable", True),
             "default": None if c.get("default") is None else str(c.get("default")),
             "comment": c.get("comment")} for c in insp.get_columns(name, schema=schema)]
    info = {"name": name, "schema": schema, "kind": kind, "columns": cols,
            "pk": [], "foreign_keys": [], "indexes": [], "ddl": ""}
    if kind == "table":
        try:
            info["pk"] = insp.get_pk_constraint(name, schema=schema).get("constrained_columns") or []
        except Exception:
            pass
        try:
            info["foreign_keys"] = [{"name": f.get("name"), "columns": f["constrained_columns"],
                                     "ref_schema": f.get("referred_schema"), "ref_table": f["referred_table"],
                                     "ref_columns": f["referred_columns"]}
                                    for f in insp.get_foreign_keys(name, schema=schema)]
        except Exception:
            pass
        try:
            info["indexes"] = [{"name": i.get("name"), "columns": [c for c in i.get("column_names", []) if c],
                                "unique": bool(i.get("unique"))} for i in insp.get_indexes(name, schema=schema)]
        except Exception:
            pass
    info["ddl"] = _ddl(eng, insp, schema, name, kind)
    return info


def _ddl(eng, insp, schema, name, kind) -> str:
    try:
        if kind in ("view", "materialized_view"):
            body = (insp.get_view_definition(name, schema=schema) or "").strip()
            if body.upper().startswith("CREATE"):
                return body
            word = "MATERIALIZED VIEW" if kind == "materialized_view" else "VIEW"
            return f"CREATE {word} {name} AS\n{body}"
        t = Table(name, MetaData(), schema=schema, autoload_with=eng)
        parts = [str(CreateTable(t).compile(dialect=eng.dialect)).strip() + ";"]
        for ix in sorted(t.indexes, key=lambda i: i.name or ""):
            parts.append(str(CreateIndex(ix).compile(dialect=eng.dialect)).strip() + ";")
        return "\n\n".join(parts)
    except Exception as e:
        return f"-- DDL could not be generated: {error_text(e)}"


def completion(wid: str, cid: str, schema: str | None) -> dict:
    """Return table and column names for editor autocomplete."""
    insp = inspect(engine_for(wid, cid))
    tables: dict = {}
    try:
        from sqlalchemy.engine.reflection import ObjectKind
        multi = insp.get_multi_columns(schema=schema, kind=ObjectKind.ANY)
        for (_, tname), cols in multi.items():
            tables[tname] = [c["name"] for c in cols]
    except Exception:
        names = insp.get_table_names(schema=schema) + insp.get_view_names(schema=schema)
        for tname in names[:400]:
            try:
                tables[tname] = [c["name"] for c in insp.get_columns(tname, schema=schema)]
            except Exception:
                tables[tname] = []
    return {"tables": tables}


# --------------------------------------------------------------------------- table data editor

def _reflect(eng, schema: str, name: str) -> Table:
    return Table(name, MetaData(), schema=schema, autoload_with=eng)


def _escape_colons(s: str) -> str:
    # text() treats ":name" as a bind parameter; user-typed filters must be literal SQL.
    return s.replace(":", "\\:")


def _python_type(col):
    try:
        return col.type.python_type
    except Exception:
        return None


def _coerce(col, v):
    """Convert a value typed into the grid into the Python type the column expects."""
    if v is None:
        return None
    pt = _python_type(col)
    if pt is None or pt is str:
        return v if isinstance(v, str) else str(v)
    s = str(v).strip()
    try:
        if pt is bool:
            return s.lower() in ("1", "true", "t", "yes", "y", "on")
        if pt is int:
            return int(s)
        if pt is float:
            return float(s)
        if pt is decimal.Decimal:
            return decimal.Decimal(s)
        if pt is dt.datetime:
            return dt.datetime.fromisoformat(s)
        if pt is dt.date:
            return dt.date.fromisoformat(s[:10])
        if pt is dt.time:
            return dt.time.fromisoformat(s)
        if pt is uuid.UUID:
            return uuid.UUID(s)
        if pt in (dict, list):
            return json.loads(s) if isinstance(v, str) else v
    except (ValueError, ArithmeticError, json.JSONDecodeError) as e:
        raise ValueError(f"Invalid value for column {col.name} ({_type_str(col.type)}): {s!r}") from e
    return v


def table_data(wid: str, cid: str, schema: str, name: str, where: str = "", order_by: str = "",
               sort: dict | None = None, limit: int = 200, offset: int = 0) -> dict:
    eng = engine_for(wid, cid)
    t = _reflect(eng, schema, name)
    pk = list(t.primary_key.columns)
    q = select(t)
    cq = select(func.count()).select_from(t)
    if where.strip():
        cond = text(_escape_colons(where))
        q, cq = q.where(cond), cq.where(cond)
    if order_by.strip():
        q = q.order_by(text(_escape_colons(order_by)))
    elif sort and sort.get("column") in t.c:
        c = t.c[sort["column"]]
        q = q.order_by(c.desc() if sort.get("desc") else c.asc())
    elif pk:
        q = q.order_by(*pk)
    elif eng.dialect.name == "mssql":
        q = q.order_by(list(t.columns)[0])  # SQL Server needs ORDER BY for OFFSET
    q = q.limit(limit).offset(offset)
    t0 = time.perf_counter()
    with eng.connect() as conn:
        rows = conn.execute(q).fetchall()
        total = conn.execute(cq).scalar()
    columns = [{"name": c.name, "type": _type_str(c.type), "pk": c.primary_key, "nullable": c.nullable,
                "editable": _python_type(c) is not bytes} for c in t.columns]
    return {"columns": columns, "rows": [[to_json_value(v) for v in r] for r in rows],
            "total": total, "pk": [c.name for c in pk], "limit": limit, "offset": offset,
            "ms": round((time.perf_counter() - t0) * 1000, 1)}


def apply_changes(wid: str, cid: str, schema: str, name: str, updates: list, inserts: list, deletes: list) -> dict:
    eng = engine_for(wid, cid)
    t = _reflect(eng, schema, name)
    pk = list(t.primary_key.columns)
    if (updates or deletes) and not pk:
        raise ValueError(f"{name} has no primary key, so rows can't be updated or deleted from the grid.")

    def match(pkvals: dict):
        return and_(*[c == _coerce(c, pkvals[c.name]) for c in pk])

    def values(raw: dict) -> dict:
        unknown = [k for k in raw if k not in t.c]
        if unknown:
            raise ValueError(f"Unknown column(s): {', '.join(unknown)}")
        return {k: _coerce(t.c[k], v) for k, v in raw.items()}

    counts = {"updated": 0, "inserted": 0, "deleted": 0}
    with eng.begin() as conn:
        for d in deletes:
            r = conn.execute(delete(t).where(match(d["pk"])))
            if r.rowcount == 0:
                raise ValueError(f"Row to delete was not found (changed by someone else?): {d['pk']}")
            counts["deleted"] += 1
        for u in updates:
            if not u.get("values"):
                continue
            r = conn.execute(update(t).where(match(u["pk"])).values(values(u["values"])))
            if r.rowcount == 0:
                raise ValueError(f"Row to update was not found (changed by someone else?): {u['pk']}")
            counts["updated"] += 1
        for i in inserts:
            conn.execute(insert(t).values(values(i.get("values") or {})))
            counts["inserted"] += 1
    return counts


# --------------------------------------------------------------------------- demo database

def ensure_demo(wid: str) -> None:
    """Create a small SQLite database and add it as a data source in workspace wid."""
    import sqlite3
    ws.HOME.mkdir(parents=True, exist_ok=True)
    path = ws.HOME / "demo.sqlite"
    con = sqlite3.connect(path)
    con.executescript("""
    CREATE TABLE IF NOT EXISTS customers (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, country TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS products (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, price NUMERIC(10,2) NOT NULL, stock INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
        ordered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, status TEXT DEFAULT 'new');
    CREATE TABLE IF NOT EXISTS order_items (
        order_id INTEGER REFERENCES orders(id), product_id INTEGER REFERENCES products(id),
        quantity INTEGER NOT NULL, PRIMARY KEY (order_id, product_id));
    CREATE INDEX IF NOT EXISTS ix_orders_customer ON orders(customer_id);
    CREATE VIEW IF NOT EXISTS order_totals AS
        SELECT o.id AS order_id, c.name AS customer, SUM(oi.quantity * p.price) AS total
        FROM orders o JOIN customers c ON c.id = o.customer_id
        JOIN order_items oi ON oi.order_id = o.id JOIN products p ON p.id = oi.product_id
        GROUP BY o.id, c.name;
    """)
    if con.execute("SELECT COUNT(*) FROM customers").fetchone()[0] == 0:
        import random
        rnd = random.Random(42)
        countries = ["New Zealand", "Australia", "USA", "UK", "Germany", "Japan"]
        first = ["Ana", "Ben", "Chloe", "Dev", "Ema", "Finn", "Grace", "Hemi", "Isla", "Jack", "Kiri", "Leo"]
        last = ["Smith", "Ngata", "Brown", "Chen", "Patel", "Wilson", "Taylor", "Kim"]
        for i in range(1, 61):
            n = f"{rnd.choice(first)} {rnd.choice(last)}"
            con.execute("INSERT INTO customers(id,name,email,country) VALUES (?,?,?,?)",
                        (i, n, f"{n.lower().replace(' ', '.')}{i}@example.com", rnd.choice(countries)))
        prods = [("Keyboard", 79.9), ("Mouse", 29.5), ("Monitor", 349.0), ("Laptop stand", 45.0),
                 ("USB-C hub", 59.99), ("Webcam", 89.0), ("Headset", 129.0), ("Desk lamp", 39.0)]
        for i, (n, p) in enumerate(prods, 1):
            con.execute("INSERT INTO products VALUES (?,?,?,?)", (i, n, p, rnd.randint(0, 200)))
        for i in range(1, 201):
            con.execute("INSERT INTO orders(id,customer_id,status) VALUES (?,?,?)",
                        (i, rnd.randint(1, 60), rnd.choice(["new", "paid", "shipped", "cancelled"])))
            for pid in rnd.sample(range(1, len(prods) + 1), rnd.randint(1, 3)):
                con.execute("INSERT INTO order_items VALUES (?,?,?)", (i, pid, rnd.randint(1, 4)))
    con.commit()
    con.close()
    save_connection(wid, {"name": "Demo (SQLite)", "type": "sqlite", "database": str(path)})
