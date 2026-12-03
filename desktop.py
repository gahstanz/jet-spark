"""Jet Spark desktop app: runs the server privately and shows it in a native window.

Run:  python desktop.py       (or the built "Jet Spark.exe")
Env:  JETSPARK_HOME           where workspaces are stored (default ~/.jetspark)
      JETSPARK_DEBUG=1        enable the window's developer tools (F12)

The window uses Microsoft Edge WebView2, which is part of Windows 10 and 11.
The server listens on a random free port on 127.0.0.1, so it never clashes with other programs.
"""
from __future__ import annotations

import ctypes
import json
import logging
import os
import socket
import sys
import threading
import webbrowser
from logging.handlers import RotatingFileHandler
from pathlib import Path


def unblock_bundle() -> None:
    """Remove Windows' "downloaded from the internet" mark from the built app's files.

    Unzipping a downloaded zip with Explorer marks every file (a Zone.Identifier stream), and .NET
    Framework refuses to load a marked DLL, so the WebView2 window fails with "Failed to resolve
    Python.Runtime.Loader.Initialize". This runs before the window's .NET code is loaded.
    """
    if not (getattr(sys, "frozen", False) and os.name == "nt"):
        return
    root = Path(sys.executable).resolve().parent
    if not os.path.exists(root / "_internal" / "pythonnet" / "runtime" / "Python.Runtime.dll:Zone.Identifier"):
        return  # not marked (built locally, or already unblocked)
    for dirpath, _dirs, files in os.walk(root):
        for name in files:
            try:
                os.remove(os.path.join(dirpath, name) + ":Zone.Identifier")
            except OSError:
                pass  # no mark on this file


unblock_bundle()

import webview  # noqa: E402  (after unblock_bundle: pywebview loads .NET DLLs)
from waitress.server import create_server

import app as jetspark
import workspaces as ws

TITLE = "Jet Spark"
log = logging.getLogger("jetspark")
_window: webview.Window | None = None


def setup_logging() -> Path:
    """Send logs (and stray prints) to ~/.jetspark/logs/jetspark.log. A windowed app has no console."""
    log_dir = ws.HOME / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    path = log_dir / "jetspark.log"
    handler = RotatingFileHandler(path, maxBytes=2_000_000, backupCount=3, encoding="utf-8")
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    root.addHandler(handler)
    if sys.stdout is None or sys.stderr is None:  # built with --windowed
        stream = open(path, "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or stream
        sys.stderr = sys.stderr or stream
    return path


def already_running() -> bool:
    """One copy at a time, so two windows don't overwrite each other's workspace files."""
    if os.name != "nt":
        return False
    kernel32 = ctypes.windll.kernel32
    already_running._mutex = kernel32.CreateMutexW(None, False, "Local\\JetSpark.SingleInstance")
    return kernel32.GetLastError() == 183  # ERROR_ALREADY_EXISTS


def message_box(text: str) -> None:
    if os.name == "nt":
        ctypes.windll.user32.MessageBoxW(None, text, TITLE, 0x40)  # MB_ICONINFORMATION
    else:
        print(text)


class Api:
    """Functions the page can call as window.pywebview.api.<name>(...)."""

    def save_file(self, name: str, text: str) -> str | None:
        ext = Path(name).suffix.lstrip(".") or "txt"
        types = (f"{ext.upper()} files (*.{ext})", "All files (*.*)")
        result = _window.create_file_dialog(webview.FileDialog.SAVE, save_filename=name, file_types=types)
        if not result:
            return None  # cancelled
        path = result if isinstance(result, str) else result[0]
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        return path

    def open_url(self, url: str) -> None:
        """Open a GitHub page (release notes, downloads) in the default browser."""
        if str(url).startswith("https://github.com/"):
            webbrowser.open(url)

    def quit(self) -> None:
        """The page has dealt with uncommitted changes and saved its state: close the window."""
        _finish_close()


def start_server() -> int:
    """Serve the Flask app with waitress on a free port. Returns the port."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(64)
    port = sock.getsockname()[1]
    # Plenty of threads: each running query or open tunnel holds one while it waits.
    server = create_server(jetspark.app, sockets=[sock], threads=16, ident="JetSpark")
    threading.Thread(target=server.run, name="waitress", daemon=True).start()
    return port


_close_lock = threading.Lock()
_close_ready = False


def on_closing() -> bool:
    """Save the open consoles before the window goes away (the page's beforeunload doesn't fire).

    The page can't be called from inside this event without deadlocking the window, so the first
    close is cancelled, the state is saved in the background, and then the window closes itself.
    """
    if _close_ready:
        return True
    timer = threading.Timer(3.0, _finish_close)  # don't let a stuck page keep the window open
    timer.daemon = True
    timer.start()
    threading.Thread(target=_save_then_close, args=(timer,), name="save-on-close", daemon=True).start()
    return False


def _save_then_close(timer: threading.Timer) -> None:
    pending = 0
    try:
        # Read the page's state synchronously and write it here, so it's on disk before the process exits.
        info = json.loads(_window.evaluate_js("desktopCloseInfo()") or "{}")
        timer.cancel()
        if info.get("body"):
            ws.save_state(info["wid"], info["body"])
        pending = info.get("pending") or 0
    except Exception:
        log.exception("Couldn't save the workspace state on close")
    timer.cancel()
    if pending:
        # Consoles in manual commit mode have uncommitted changes. The page asks the user to commit or
        # roll back each one, then calls Api.quit(); if they cancel, the window stays open.
        _window.evaluate_js("void desktopQuit()")
        return
    _finish_close()


def _finish_close() -> None:
    global _close_ready
    with _close_lock:
        if _close_ready:
            return
        _close_ready = True
    _window.destroy()


def main() -> None:
    global _window
    if already_running():
        message_box("Jet Spark is already running.")
        return
    log_path = setup_logging()
    try:
        jetspark.startup()
        port = start_server()
    except Exception:
        log.exception("Jet Spark failed to start")
        message_box(f"Jet Spark couldn't start. Details are in:\n{log_path}")
        return
    log.info("Serving on http://127.0.0.1:%s; workspaces in %s", port, ws.HOME)

    _window = webview.create_window(TITLE, f"http://127.0.0.1:{port}/", js_api=Api(),
                                    width=1440, height=900, min_size=(900, 600), maximized=True,
                                    background_color="#1e1f22", text_select=True)
    _window.events.closing += on_closing
    webview.start(debug=bool(jetspark.env("DEBUG")), gui="edgechromium")

    # The window is closed and its state saved. Exit now: tearing down the .NET runtime that hosts
    # WebView2 takes seconds, and SSH tunnels already close with the process (see tunnel.py).
    log.info("Jet Spark closed")
    logging.shutdown()
    if os.name == "nt":  # skips DLL unload hooks, where the .NET runtime spends its shutdown time
        k32 = ctypes.windll.kernel32
        k32.TerminateProcess(ctypes.c_void_p(k32.GetCurrentProcess()), 0)
    os._exit(0)


if __name__ == "__main__":
    main()
