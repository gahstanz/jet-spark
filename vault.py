"""Encrypts saved passwords so connections.json never holds them in plain text.

On Windows, secrets are encrypted with DPAPI (the same protection Windows uses for saved browser and
Wi-Fi passwords). Only the same Windows user on the same PC can decrypt them, and no master password
is needed. Elsewhere, they're encrypted with a key stored in ~/.jetspark/secret.key (readable only by
you), which keeps them out of the file but is weaker: anyone who can read your home folder can read the key.

Stored form: "enc:dpapi:<base64>" or "enc:fernet:<token>". Values without the prefix are older plain
text passwords; they're read as they are and encrypted the next time the file is saved.
"""
from __future__ import annotations

import base64
import logging
import os

import workspaces as ws

PREFIX = "enc:"
_ENTROPY = b"JetSpark saved password"
log = logging.getLogger("jetspark.vault")


class VaultError(Exception):
    pass


# --------------------------------------------------------------------------- Windows DPAPI
if os.name == "nt":
    import ctypes
    from ctypes import wintypes

    class _Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    _crypt32 = ctypes.windll.crypt32
    _kernel32 = ctypes.windll.kernel32
    _crypt32.CryptProtectData.argtypes = [ctypes.POINTER(_Blob), wintypes.LPCWSTR, ctypes.POINTER(_Blob),
                                          ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_Blob)]
    _crypt32.CryptUnprotectData.argtypes = [ctypes.POINTER(_Blob), ctypes.c_void_p, ctypes.POINTER(_Blob),
                                            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_Blob)]
    _kernel32.LocalFree.argtypes = [ctypes.c_void_p]
    _UI_FORBIDDEN = 0x1

    def _blob(data: bytes) -> tuple[_Blob, ctypes.Array]:
        buf = ctypes.create_string_buffer(data, len(data))
        return _Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf

    def _dpapi(func, data: bytes, *desc) -> bytes:
        inp, _keep = _blob(data)
        ent, _keep2 = _blob(_ENTROPY)
        out = _Blob()
        if not func(ctypes.byref(inp), *(desc or (None,)), ctypes.byref(ent), None, None, _UI_FORBIDDEN,
                    ctypes.byref(out)):
            raise VaultError(f"Windows DPAPI failed (error {ctypes.GetLastError()})")
        try:
            return ctypes.string_at(out.pbData, out.cbData)
        finally:
            _kernel32.LocalFree(out.pbData)

    def _encrypt(plain: str) -> str:
        data = _dpapi(_crypt32.CryptProtectData, plain.encode("utf-8"), "Jet Spark")
        return "dpapi:" + base64.b64encode(data).decode("ascii")

    def _decrypt_dpapi(data: str) -> str:
        return _dpapi(_crypt32.CryptUnprotectData, base64.b64decode(data)).decode("utf-8")


# --------------------------------------------------------------------------- other systems: key file
_fernet = None


def _key():
    global _fernet
    if _fernet is None:
        from cryptography.fernet import Fernet
        path = ws.HOME / "secret.key"
        if not path.exists():
            ws.HOME.mkdir(parents=True, exist_ok=True)
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(Fernet.generate_key())
        _fernet = Fernet(path.read_bytes().strip())
    return _fernet


if os.name != "nt":
    def _encrypt(plain: str) -> str:
        return "fernet:" + _key().encrypt(plain.encode("utf-8")).decode("ascii")

    def _decrypt_dpapi(data: str) -> str:
        raise VaultError("it was encrypted by Windows on another computer")


# --------------------------------------------------------------------------- public API
def is_encrypted(value) -> bool:
    return isinstance(value, str) and value.startswith(PREFIX)


def encrypt(value: str) -> str:
    """Encrypt a secret for saving. Empty values stay empty, so "no password" is still visible."""
    if not value or is_encrypted(value):
        return value or ""
    return PREFIX + _encrypt(value)


def decrypt(value: str) -> str:
    """Decrypt a saved secret. Plain text from older versions is returned unchanged."""
    if not is_encrypted(value):
        return value or ""
    kind, _, data = value[len(PREFIX):].partition(":")
    try:
        if kind == "dpapi":
            return _decrypt_dpapi(data)
        if kind == "fernet":
            return _key().decrypt(data.encode("ascii")).decode("utf-8")
        raise VaultError(f"unknown encryption {kind!r}")
    except Exception as e:
        # Copied from another PC or Windows user: the password can't be recovered here. Treat it as
        # unset so the data source still loads; the user re-enters it in Edit data source.
        log.warning("A saved password couldn't be decrypted, so it was ignored: %s", e)
        return ""
