"""SSH tunnels for database connections, optionally through jump hosts (like DBeaver).

A connection's "ssh" settings look like:
    {"enabled": true, "implementation": "auto"|"openssh"|"builtin", "trust_unknown": false,
     "remote_host": "", "local_port": "", "server": {hop}, "jumps": [{hop}, ...]}
    hop = {"id", "host", "port", "user", "auth": "agent"|"password"|"key", "password", "key_path", "passphrase"}

Jump hosts are connected in order: jumps[0] is reached directly, each later hop is reached
through the previous one, and the server opens the final connection to the database.
A host can be a ~/.ssh/config alias; blank user/port/key come from that config.

Two implementations share one local forwarder (127.0.0.1:<local_port>):
  * openssh  runs the system ssh client (ssh -N -L … -J …). It supports everything your
             terminal does: agent, ~/.ssh/config with Include, host certificates (@cert-authority),
             HostKeyAlias, extra known_hosts files. Used by default when ssh is installed.
  * builtin  uses paramiko. It's needed for password logins and passphrase-protected key files,
             which ssh can't take non-interactively.
"""
from __future__ import annotations

import getpass
import glob
import io
import logging
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
from collections import deque
from pathlib import Path

import paramiko

log = logging.getLogger("jetspark.tunnel")
SSH_DIR = Path.home() / ".ssh"
AUTH_TYPES = ("agent", "password", "key")
IMPLEMENTATIONS = ("auto", "openssh", "builtin")
TIMEOUT = 20


class TunnelError(Exception):
    pass


# --------------------------------------------------------------------------- shared local forwarder

class _Forwarder:
    """Listens on 127.0.0.1 and pipes each accepted connection to an upstream from _upstream()."""

    route = ""

    def _listen(self, local_port) -> None:
        self.closed = False
        self.last_error = None
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            self.server.bind(("127.0.0.1", int(local_port or 0)))
        except OSError as e:
            raise TunnelError(f"Can't listen on local port {local_port}: {e}")
        self.server.listen(32)
        self.local_port = self.server.getsockname()[1]
        threading.Thread(target=self._accept_loop, name=f"tunnel-{self.local_port}", daemon=True).start()

    def _upstream(self):
        raise NotImplementedError

    def _accept_loop(self) -> None:
        while not self.closed:
            try:
                client, _ = self.server.accept()
            except OSError:
                break
            threading.Thread(target=self._handle, args=(client,), daemon=True).start()

    def _handle(self, client: socket.socket) -> None:
        try:
            up = self._upstream()
        except Exception as e:
            self.last_error = f"SSH tunnel ({self.route}): {e}"
            log.warning(self.last_error)
            client.close()
            return
        self.last_error = None
        done = threading.Event()

        def close_both():
            if not done.is_set():
                done.set()
                for s in (up, client):
                    try:
                        s.close()
                    except Exception:
                        pass

        def pump(recv, send):
            try:
                while True:
                    data = recv(65536)
                    if not data:
                        break
                    send(data)
            except Exception:
                pass
            finally:
                close_both()

        threading.Thread(target=pump, args=(client.recv, up.sendall), daemon=True).start()
        pump(up.recv, client.sendall)

    def _stop_listening(self) -> None:
        self.closed = True
        try:
            self.server.close()
        except Exception:
            pass


# --------------------------------------------------------------------------- system OpenSSH

def find_ssh() -> str | None:
    """Prefer Win32-OpenSSH, which talks to the Windows ssh-agent service; Git's ssh does not."""
    if os.name == "nt":
        for p in (r"C:\Program Files\OpenSSH\ssh.exe", r"C:\Windows\System32\OpenSSH\ssh.exe"):
            if os.path.isfile(p):
                return p
    return shutil.which("ssh")


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


_job = None


def _kill_with_parent(proc: subprocess.Popen) -> None:
    """On Windows, tie ssh.exe to this process with a job object so it can't outlive Jet Spark."""
    global _job
    if os.name != "nt":
        return
    try:
        import ctypes
        from ctypes import wintypes

        class BasicLimits(ctypes.Structure):
            _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                        ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                        ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                        ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                        ("SchedulingClass", wintypes.DWORD)]

        class IoCounters(ctypes.Structure):
            _fields_ = [(n, ctypes.c_uint64) for n in ("r", "w", "o", "rb", "wb", "ob")]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [("Basic", BasicLimits), ("Io", IoCounters), ("ProcessMemoryLimit", ctypes.c_size_t),
                        ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                        ("PeakJobMemoryUsed", ctypes.c_size_t)]

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        if _job is None:
            job = k32.CreateJobObjectW(None, None)
            info = ExtendedLimits()
            info.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))
            _job = job
        k32.AssignProcessToJobObject(_job, int(proc._handle))
    except Exception as e:  # best effort; Tunnel.close() still stops the process normally
        log.debug("Couldn't attach ssh to a job object: %s", e)


def _hop_token(h: dict, with_user_port: bool = True) -> str:
    host = str(h.get("host") or "").strip()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"  # IPv6
    if not with_user_port:
        return host
    user, port = str(h.get("user") or "").strip(), str(h.get("port") or "").strip()
    return (f"{user}@" if user else "") + host + (f":{port}" if port else "")


class OpenSSHTunnel(_Forwarder):
    def __init__(self, ssh: dict, target_host: str, target_port: int):
        self.exe = find_ssh()
        if not self.exe:
            raise TunnelError("No ssh client was found. Install OpenSSH, or choose the built-in SSH implementation.")
        self.ssh = ssh
        self.target = (target_host, int(target_port))
        jumps = list(ssh.get("jumps") or [])
        self.route = " → ".join([_hop_token(h) for h in jumps] + [_hop_token(ssh["server"])]) + \
            f" → {target_host}:{target_port}"
        self.proc = None
        self.stderr = deque(maxlen=60)
        self._lock = threading.Lock()
        self._dir = tempfile.mkdtemp(prefix="jetspark-ssh-")
        self._write_config()
        try:
            self._start()  # fail now, with ssh's own error message, if any hop is unreachable
            self._listen(ssh.get("local_port"))
        except Exception:
            self.close()
            raise

    def _write_config(self) -> None:
        lines = ["# Generated by Jet Spark for one tunnel. Options set here win over your own config.",
                 "Host *", "  BatchMode yes", "  ServerAliveInterval 30", "  ServerAliveCountMax 3",
                 f"  ConnectTimeout {TIMEOUT}"]
        if self.ssh.get("trust_unknown"):
            lines += ["  StrictHostKeyChecking no", f"  UserKnownHostsFile {os.devnull}",
                      f"  GlobalKnownHostsFile {os.devnull}", "  LogLevel ERROR"]
        for h in list(self.ssh.get("jumps") or []) + [self.ssh["server"]]:
            if h.get("auth") == "key" and h.get("key_path"):
                key = os.path.expanduser(str(h["key_path"]).strip())
                lines += [f"Host {_hop_token(h, False)}", f'  IdentityFile "{key}"', "  IdentitiesOnly yes"]
        lines.append("Host *")  # end the last block before including the user's config
        user_cfg = SSH_DIR / "config"
        if user_cfg.is_file():
            lines.append(f'Include "{user_cfg}"')
        if os.name == "nt":
            sys_cfg = Path(os.environ.get("PROGRAMDATA", r"C:\ProgramData")) / "ssh" / "ssh_config"
        else:
            sys_cfg = Path("/etc/ssh/ssh_config")
        if sys_cfg.is_file():
            lines.append(f'Include "{sys_cfg}"')
        self.config_path = os.path.join(self._dir, "config")
        Path(self.config_path).write_text("\n".join(lines) + "\n", "utf-8")

    def _command(self, port: int) -> list:
        th, tp = self.target
        th = f"[{th}]" if ":" in th else th
        server = self.ssh["server"]
        cmd = [self.exe, "-F", self.config_path, "-N", "-T", "-v",
               "-o", "ExitOnForwardFailure=yes", "-L", f"127.0.0.1:{port}:{th}:{tp}"]
        jumps = list(self.ssh.get("jumps") or [])
        if jumps:
            cmd += ["-J", ",".join(_hop_token(h) for h in jumps)]
        if str(server.get("user") or "").strip():
            cmd += ["-l", str(server["user"]).strip()]
        if str(server.get("port") or "").strip():
            cmd += ["-p", str(server["port"]).strip()]
        cmd.append(_hop_token(server, False))
        return cmd

    def _drain(self, proc, ready: threading.Event) -> None:
        for raw in proc.stderr:
            line = raw.decode("utf-8", errors="replace").rstrip()
            self.stderr.append(line)
            # Only our own listener counts: with -J, the jump connection logs its own progress here too.
            if f"Local forwarding listening on 127.0.0.1 port {self.ssh_port}." in line:
                ready.set()
            elif "open failed:" in line:  # e.g. "channel 1: open failed: connect failed: No route to host"
                self.last_error = f"SSH tunnel ({self.route}): {line.split('open failed:', 1)[1].strip()}"
        ready.set()

    def _error_text(self) -> str:
        lines = [l for l in self.stderr if not l.startswith("debug") and not l.startswith("Warning: Permanently added")]
        if not lines:
            lines = list(self.stderr)[-6:]
        text = "\n".join(lines[-8:]).strip() or "ssh exited without an error message"
        if "not a listed principal" in text:
            text += ("\nTip: the server's host certificate doesn't list the name or IP address used here. Use the host "
                     "name from its certificate (or a ~/.ssh/config alias with HostKeyAlias), or tick "
                     "'Skip host key verification' on the SSH tab.")
        elif "Host key verification failed" in text:
            text += ("\nTip: connect once with ssh to trust this host's key, or tick 'Skip host key verification' "
                     "on the SSH tab.")
        return text

    def _start(self) -> None:
        for attempt in range(2):  # retry once if the picked local port was taken in the meantime
            self.ssh_port = _free_port()
            self.stderr.clear()
            ready = threading.Event()
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self.proc = subprocess.Popen(self._command(self.ssh_port), stdin=subprocess.DEVNULL,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, creationflags=flags)
            _kill_with_parent(self.proc)
            threading.Thread(target=self._drain, args=(self.proc, ready), daemon=True).start()
            deadline = time.time() + TIMEOUT * (2 + len(self.ssh.get("jumps") or []))
            while time.time() < deadline:
                if ready.wait(0.2):
                    break
            time.sleep(0.05)
            if self.proc.poll() is None and ready.is_set():
                return
            err = self._error_text()
            self._kill()
            if "Address already in use" in err or "cannot listen" in err.lower():
                continue
            if self.proc.returncode is None:
                raise TunnelError(f"SSH tunnel timed out connecting via {self.route}")
            raise TunnelError(f"SSH tunnel failed ({self.route}):\n{err}")
        raise TunnelError("SSH tunnel couldn't find a free local port.")

    def _kill(self) -> None:
        p = self.proc
        if p is not None and p.poll() is None:
            p.terminate()
            try:
                p.wait(5)
            except subprocess.TimeoutExpired:
                p.kill()

    def _upstream(self):
        with self._lock:
            if self.closed:
                raise TunnelError("The tunnel is closed.")
            if self.proc is None or self.proc.poll() is not None:
                log.info("ssh exited (%s); restarting %s", self._error_text(), self.route)
                self._start()  # e.g. after sleep or a network change
        return socket.create_connection(("127.0.0.1", self.ssh_port), timeout=TIMEOUT)

    def close(self) -> None:
        if hasattr(self, "server"):
            self._stop_listening()
        else:
            self.closed = True  # failed before the listener started
        with self._lock:
            self._kill()
        shutil.rmtree(self._dir, ignore_errors=True)


# --------------------------------------------------------------------------- built-in (paramiko)

def _config_lines(path: Path, seen: set, depth: int = 0) -> list:
    """Read an ssh config file, inlining Include directives (paramiko doesn't support them)."""
    if depth > 8 or path in seen or not path.is_file():
        return []
    seen.add(path)
    out = []
    for line in path.read_text("utf-8", errors="replace").splitlines():
        m = re.match(r"\s*include\s+(.+)$", line, re.I)
        if not m:
            out.append(line)
            continue
        for pattern in m.group(1).split():
            p = Path(os.path.expanduser(pattern.strip('"')))
            if not p.is_absolute():
                p = SSH_DIR / p
            for f in sorted(glob.glob(str(p))):
                out.extend(_config_lines(Path(f), seen, depth + 1))
    return out


def ssh_config() -> paramiko.SSHConfig:
    cfg = paramiko.SSHConfig()
    cfg.parse(io.StringIO("\n".join(_config_lines(SSH_DIR / "config", set()))))
    return cfg


class Hop:
    """One SSH host for the built-in implementation, with blanks filled from ~/.ssh/config."""

    def __init__(self, spec: dict, cfg: paramiko.SSHConfig):
        alias = str(spec.get("host") or "").strip()
        if not alias:
            raise TunnelError("An SSH host is missing its host name.")
        found = cfg.lookup(alias)
        self.host = found.get("hostname", alias)
        self.port = int(spec.get("port") or found.get("port") or 22)
        self.user = str(spec.get("user") or "").strip() or found.get("user") or getpass.getuser()
        self.auth = spec.get("auth") if spec.get("auth") in AUTH_TYPES else "agent"
        self.password = spec.get("password") or None
        self.passphrase = spec.get("passphrase") or None
        key = str(spec.get("key_path") or "").strip()
        self.key_files = [os.path.expanduser(key)] if key else [
            os.path.expanduser(k) for k in found.get("identityfile", []) if os.path.isfile(os.path.expanduser(k))]

    def __str__(self) -> str:
        return f"{self.user}@{self.host}:{self.port}"


class _RejectUnknown(paramiko.MissingHostKeyPolicy):
    def missing_host_key(self, client, hostname, key):
        raise TunnelError(
            f"The host key for {hostname} isn't in ~/.ssh/known_hosts. The built-in SSH implementation can't "
            "check host certificates; use the OpenSSH implementation, connect once with ssh to trust the key, "
            "or tick 'Skip host key verification'.")


def _load_known_hosts(client: paramiko.SSHClient) -> None:
    """Load ~/.ssh/known_hosts*, skipping @cert-authority/@revoked lines paramiko can't parse."""
    keys = client.get_host_keys()
    for path in sorted(SSH_DIR.glob("known_hosts*")):
        if not path.is_file() or path.suffix == ".old":
            continue
        for lineno, line in enumerate(path.read_text("utf-8", errors="replace").splitlines(), 1):
            line = line.strip()
            if not line or line.startswith(("#", "@")):
                continue
            try:
                entry = paramiko.hostkeys.HostKeyEntry.from_line(line, lineno)
            except Exception:
                continue
            if entry is not None and entry.key is not None:
                for name in entry.hostnames:
                    keys.add(name, entry.key.get_name(), entry.key)


def _windows_openssh_agent():
    """paramiko prefers Pageant on Windows, and Pageant emulators reject large messages (e.g. with
    certificate keys). Talk to the Windows OpenSSH agent's named pipe directly when it's running."""
    if os.name != "nt":
        return None
    try:
        from paramiko.win_openssh import OpenSSHAgentConnection, can_talk_to_agent
        if not can_talk_to_agent():
            return None

        class PipeAgent(paramiko.agent.AgentSSH):
            def __init__(self):
                super().__init__()
                self._connect(OpenSSHAgentConnection())

            def close(self):
                self._close()

        return PipeAgent()
    except Exception as e:
        log.debug("Windows OpenSSH agent unavailable: %s", e)
        return None


def _connect_hop(hop: Hop, sock, trust_unknown: bool) -> paramiko.SSHClient:
    client = paramiko.SSHClient()
    if hop.auth == "agent":
        client._agent = _windows_openssh_agent()  # used by SSHClient.connect(allow_agent=True); None = default
    if trust_unknown:
        client.set_missing_host_key_policy(paramiko.AutoAddPolicy())  # kept in memory only, never saved
    else:
        _load_known_hosts(client)
        client.set_missing_host_key_policy(_RejectUnknown())
    kw = dict(hostname=hop.host, port=hop.port, username=hop.user, sock=sock,
              timeout=TIMEOUT, banner_timeout=TIMEOUT, auth_timeout=TIMEOUT)
    if hop.auth == "password":
        kw.update(password=hop.password, allow_agent=False, look_for_keys=False)
    elif hop.auth == "key":
        if not hop.key_files:
            raise TunnelError(f"No private key file is set for {hop}.")
        kw.update(key_filename=hop.key_files, passphrase=hop.passphrase, allow_agent=False, look_for_keys=False)
    else:  # agent, plus any IdentityFile from ~/.ssh/config
        kw.update(allow_agent=True, look_for_keys=False, key_filename=hop.key_files or None)
    try:
        client.connect(**kw)
    except TunnelError:
        client.close()
        raise
    except paramiko.BadHostKeyException:
        client.close()
        raise TunnelError(f"The host key for {hop.host} has CHANGED since it was saved in known_hosts. "
                          "This could be a man-in-the-middle attack; check with your admin before connecting.")
    except paramiko.AuthenticationException as e:
        client.close()
        how = {"agent": "SSH agent keys", "password": "password", "key": "key file"}[hop.auth]
        raise TunnelError(f"SSH login to {hop} failed using the {how}: {e}")
    except Exception as e:
        client.close()
        raise TunnelError(f"Can't reach SSH host {hop}: {e}")
    client.get_transport().set_keepalive(30)
    return client


class BuiltinTunnel(_Forwarder):
    def __init__(self, ssh: dict, target_host: str, target_port: int):
        cfg = ssh_config()
        self.hops = [Hop(s, cfg) for s in list(ssh.get("jumps") or []) + [ssh["server"]]]
        self.target = (target_host, int(target_port))
        self.trust_unknown = bool(ssh.get("trust_unknown"))
        self.route = " → ".join(str(h) for h in self.hops) + f" → {target_host}:{target_port}"
        self.clients: list = []
        self._lock = threading.Lock()
        self._open_chain()  # fail now, with a clear message, if any hop is unreachable
        try:
            self._listen(ssh.get("local_port"))
        except Exception:
            self._close_clients()
            raise

    def _open_chain(self) -> None:
        self._close_clients()
        clients, sock = [], None
        try:
            for i, hop in enumerate(self.hops):
                if i:
                    try:
                        sock = clients[-1].get_transport().open_channel(
                            "direct-tcpip", (hop.host, hop.port), ("127.0.0.1", 0), timeout=TIMEOUT)
                    except Exception as e:
                        raise TunnelError(f"Jump host {self.hops[i - 1]} couldn't reach {hop.host}:{hop.port}: {e}")
                clients.append(_connect_hop(hop, sock, self.trust_unknown))
        except Exception:
            for c in reversed(clients):
                c.close()
            raise
        self.clients = clients

    def _close_clients(self) -> None:
        for c in reversed(self.clients):
            try:
                c.close()
            except Exception:
                pass
        self.clients = []

    def _upstream(self):
        with self._lock:
            if self.closed:
                raise TunnelError("The tunnel is closed.")
            t = self.clients[-1].get_transport() if self.clients else None
            if t is None or not t.is_active():
                log.info("SSH tunnel dropped; reconnecting %s", self.route)
                self._open_chain()
                t = self.clients[-1].get_transport()
        return t.open_channel("direct-tcpip", self.target, ("127.0.0.1", 0), timeout=TIMEOUT)

    def close(self) -> None:
        self._stop_listening()
        with self._lock:
            self._close_clients()


# --------------------------------------------------------------------------- entry point

def needs_builtin(ssh: dict) -> bool:
    """Password logins and passphrase-protected keys can't be answered by a non-interactive ssh."""
    for h in list(ssh.get("jumps") or []) + [ssh.get("server") or {}]:
        if h.get("auth") == "password" or (h.get("auth") == "key" and h.get("passphrase")):
            return True
    return False


def open_tunnel(ssh: dict, target_host: str, target_port: int):
    ssh = {**ssh, "server": ssh.get("server") or {}}
    for h in list(ssh.get("jumps") or []) + [ssh["server"]]:
        if not str(h.get("host") or "").strip():
            raise TunnelError("Every SSH host and jump host needs a host name (or ~/.ssh/config alias).")
    target = (ssh.get("remote_host") or "").strip() or target_host
    impl = ssh.get("implementation") if ssh.get("implementation") in IMPLEMENTATIONS else "auto"
    if impl == "auto":
        impl = "builtin" if needs_builtin(ssh) or not find_ssh() else "openssh"
    if impl == "openssh" and needs_builtin(ssh):
        raise TunnelError("The OpenSSH implementation can't use saved passwords or key passphrases. "
                          "Choose 'Built-in', or load the key into your SSH agent.")
    return (OpenSSHTunnel if impl == "openssh" else BuiltinTunnel)(ssh, target, target_port)
