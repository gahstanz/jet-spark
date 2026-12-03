"""Checks GitHub for a newer Jet Spark release and installs it into the desktop build.

Releases are tagged vX.Y.Z on GitHub and carry JetSpark-windows.zip (made by build.bat). Installing:
  1. download()  fetches the zip in the background and unpacks it into <app folder>/.update-new
  2. apply()     starts a small PowerShell script, then the app quits. The script waits for the app to
                 exit, swaps the old files for the new ones, and starts the new version. If anything
                 fails it puts the old files back and starts them instead.
Only the built app (Jet Spark.exe) can install updates. Running from source just links to the release.

Env:  JETSPARK_NO_UPDATE_CHECK=1   never contact GitHub
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import zipfile
from pathlib import Path

import workspaces as ws

VERSION = "1.0.0"
REPO = "gahstanz/jet-spark"
ASSET = "JetSpark-windows.zip"
EXE = "Jet Spark.exe"
API_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
RELEASES_URL = f"https://github.com/{REPO}/releases"
CHECK_EVERY = 6 * 3600  # seconds between GitHub checks while the app stays open

log = logging.getLogger("jetspark.updater")
_lock = threading.Lock()
_cache: dict = {"at": 0.0, "release": None}
_progress: dict = {"state": "idle"}  # idle | downloading | ready | error


def disabled() -> bool:
    return bool(os.environ.get("JETSPARK_NO_UPDATE_CHECK") or os.environ.get("JET_SPARK_NO_UPDATE_CHECK"))


def frozen() -> bool:
    """True in the PyInstaller build, which is the only thing that can update itself."""
    return bool(getattr(sys, "frozen", False)) and os.name == "nt"


def app_dir() -> Path:
    return Path(sys.executable).resolve().parent


def parse_version(v: str) -> tuple[int, ...]:
    nums = re.findall(r"\d+", (v or "").split("-")[0].split("+")[0])
    return tuple(int(n) for n in nums[:3]) or (0,)


def _settings_path() -> Path:
    return ws.HOME / "update.json"


def _settings() -> dict:
    try:
        return json.loads(_settings_path().read_text("utf-8"))
    except (OSError, ValueError):
        return {}


def skip(version: str) -> None:
    """Don't offer this version again (a newer one will still be offered)."""
    s = _settings()
    s["skipped"] = version
    _settings_path().write_text(json.dumps(s, indent=2), "utf-8")


def _get(url: str, timeout: float = 15):
    req = urllib.request.Request(url, headers={
        "User-Agent": f"JetSpark/{VERSION}", "Accept": "application/vnd.github+json"})
    return urllib.request.urlopen(req, timeout=timeout)


def _latest(force: bool) -> dict | None:
    with _lock:
        if not force and _cache["release"] and time.time() - _cache["at"] < CHECK_EVERY:
            return _cache["release"]
    with _get(API_URL) as res:
        rel = json.load(res)
    asset = next((a for a in rel.get("assets") or [] if a.get("name") == ASSET), None)
    info = {
        "version": (rel.get("tag_name") or "").lstrip("vV"),
        "name": rel.get("name") or rel.get("tag_name") or "",
        "notes": (rel.get("body") or "").strip(),
        "url": rel.get("html_url") or RELEASES_URL,
        "published": rel.get("published_at"),
        "asset_url": asset and asset.get("browser_download_url"),
        "asset_size": asset and asset.get("size"),
        "asset_digest": asset and asset.get("digest"),  # "sha256:..." on newer GitHub releases
    }
    with _lock:
        _cache.update(at=time.time(), release=info)
    return info


def check(force: bool = False) -> dict:
    """What the page needs to decide whether to show the update banner."""
    out = {"current": VERSION, "can_install": frozen(), "releases_url": RELEASES_URL, "update": False}
    if disabled():
        return {**out, "disabled": True}
    try:
        rel = _latest(force)
    except Exception as e:  # offline, rate-limited, no releases yet (404)...
        log.info("Update check failed: %s", e)
        return {**out, "error": str(e)}
    newer = parse_version(rel["version"]) > parse_version(VERSION)
    skipped = not force and _settings().get("skipped") == rel["version"]
    return {**out, "latest": rel["version"], "name": rel["name"], "notes": rel["notes"], "url": rel["url"],
            "update": newer and not skipped, "newer": newer,
            "can_install": frozen() and bool(rel["asset_url"])}


# ---------------------------------------------------------------- installing (built app only)
def progress() -> dict:
    with _lock:
        return dict(_progress)


def _set(**kw) -> None:
    with _lock:
        _progress.clear()
        _progress.update(kw)


def download() -> dict:
    """Start downloading and unpacking the latest release in the background. Poll progress()."""
    if not frozen():
        raise RuntimeError("Only the installed desktop app can update itself. Download the new version from GitHub.")
    with _lock:
        if _progress.get("state") in ("downloading", "ready"):
            return dict(_progress)
    rel = _latest(force=True)
    if parse_version(rel["version"]) <= parse_version(VERSION):
        raise RuntimeError("You already have the latest version.")
    if not rel["asset_url"]:
        raise RuntimeError(f"The {rel['version']} release has no {ASSET} to download.")
    target = app_dir()
    if not os.access(target, os.W_OK):
        raise RuntimeError(f"Jet Spark can't write to {target}. Move the Jet Spark folder somewhere you can "
                           f"write to (like Documents), or download the update yourself from GitHub.")
    _set(state="downloading", version=rel["version"], done=0, total=rel["asset_size"] or 0)
    threading.Thread(target=_download, args=(rel, target), name="update-download", daemon=True).start()
    return progress()


def _download(rel: dict, target: Path) -> None:
    tmp = Path(tempfile.mkdtemp(prefix="jetspark-update-"))
    try:
        zpath = tmp / ASSET
        sha = hashlib.sha256()
        with _get(rel["asset_url"], timeout=60) as res, open(zpath, "wb") as f:
            total = int(res.headers.get("Content-Length") or rel["asset_size"] or 0)
            done = 0
            while chunk := res.read(256 * 1024):
                f.write(chunk)
                sha.update(chunk)
                done += len(chunk)
                _set(state="downloading", version=rel["version"], done=done, total=total)
        digest = rel.get("asset_digest") or ""
        if digest.startswith("sha256:") and digest[7:].lower() != sha.hexdigest():
            raise RuntimeError("The download is damaged (its checksum doesn't match). Try again later.")

        new_dir = target / ".update-new"
        shutil.rmtree(new_dir, ignore_errors=True)
        new_dir.mkdir()
        with zipfile.ZipFile(zpath) as z:
            for name in z.namelist():  # refuse paths that would escape the folder
                p = (new_dir / name).resolve()
                if new_dir.resolve() not in p.parents and p != new_dir.resolve():
                    raise RuntimeError(f"The download contains an unsafe path: {name}")
            z.extractall(new_dir)
        # The zip holds a "Jet Spark" folder; flatten it so .update-new looks like the app folder.
        exes = list(new_dir.glob(f"*/{EXE}")) or list(new_dir.glob(EXE))
        if not exes:
            raise RuntimeError(f"The download doesn't contain {EXE}.")
        root = exes[0].parent
        if root != new_dir:
            for item in root.iterdir():
                shutil.move(str(item), str(new_dir / item.name))
            root.rmdir()
        _set(state="ready", version=rel["version"])
        log.info("Update %s downloaded to %s", rel["version"], new_dir)
    except Exception as e:
        log.exception("Update download failed")
        shutil.rmtree(target / ".update-new", ignore_errors=True)
        _set(state="error", error=str(e))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


_SCRIPT = r"""
param([int]$ProcessId, [string]$AppDir, [string]$Log)
$ErrorActionPreference = 'Stop'
function Write-Log($m) { Add-Content -LiteralPath $Log -Value ("{0} INFO jetspark.updater: {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m) }
$new = Join-Path $AppDir '.update-new'
$old = Join-Path $AppDir '.update-old'
$exe = Join-Path $AppDir 'Jet Spark.exe'
try {
    Wait-Process -Id $ProcessId -Timeout 60 -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 40 -and (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
    Start-Sleep -Milliseconds 500
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Recurse -Force }
    New-Item -ItemType Directory -Path $old | Out-Null
    # Move the old version aside (same folder, so these are quick renames), then move the new one in.
    foreach ($item in Get-ChildItem -LiteralPath $new -Force) {
        $cur = Join-Path $AppDir $item.Name
        if (Test-Path -LiteralPath $cur) { Move-Item -LiteralPath $cur -Destination $old }
    }
    foreach ($item in Get-ChildItem -LiteralPath $new -Force) { Move-Item -LiteralPath $item.FullName -Destination $AppDir }
    Remove-Item -LiteralPath $new -Recurse -Force
    Write-Log 'Update installed; starting the new version'
    Start-Process -FilePath $exe -WorkingDirectory $AppDir
    Start-Sleep -Seconds 2
    Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
} catch {
    Write-Log ("Update failed, restoring the previous version: {0}" -f $_)
    if (Test-Path -LiteralPath $old) {
        foreach ($item in Get-ChildItem -LiteralPath $old -Force) {
            $cur = Join-Path $AppDir $item.Name
            if (Test-Path -LiteralPath $cur) { Remove-Item -LiteralPath $cur -Recurse -Force -ErrorAction SilentlyContinue }
            Move-Item -LiteralPath $item.FullName -Destination $AppDir -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $old -Recurse -Force -ErrorAction SilentlyContinue
    }
    Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath $exe -WorkingDirectory $AppDir
}
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
"""


def apply() -> None:
    """Start the script that swaps in the downloaded version once this process exits. The caller quits."""
    if progress().get("state") != "ready":
        raise RuntimeError("The update hasn't finished downloading.")
    script = Path(tempfile.gettempdir()) / f"jetspark-update-{os.getpid()}.ps1"
    script.write_text(_SCRIPT, "utf-8-sig")  # BOM: Windows PowerShell 5 reads BOM-less files as ANSI
    log_path = ws.HOME / "logs" / "jetspark.log"
    cmd = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
           "-File", str(script), "-ProcessId", str(os.getpid()), "-AppDir", str(app_dir()), "-Log", str(log_path)]
    # A hidden console, not DETACHED_PROCESS: PowerShell silently does nothing without a console.
    # Break away from any job object we were started in, so the updater outlives this process.
    no_window, new_group, breakaway = 0x08000000, 0x00000200, 0x01000000
    kw = dict(close_fds=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
              cwd=tempfile.gettempdir())
    try:
        subprocess.Popen(cmd, creationflags=no_window | new_group | breakaway, **kw)
    except OSError:  # the job doesn't allow breaking away
        subprocess.Popen(cmd, creationflags=no_window | new_group, **kw)
    log.info("Updater started; quitting so it can install %s", progress().get("version"))


def cleanup() -> None:
    """At startup: remove leftovers of an update that was downloaded but never applied (or that failed)."""
    if not frozen():
        return
    for name in (".update-new", ".update-old"):
        shutil.rmtree(app_dir() / name, ignore_errors=True)
