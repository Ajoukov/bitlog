"""One-way, individually salted password hashes (no external dependencies)."""

import hashlib
import hmac
import secrets


# OWASP scrypt configuration: 32 MiB per derivation, three parallelization units.
_N = 2**15
_R = 8
_P = 3
_MAXMEM = 64 * 1024 * 1024
_PREFIX = "scrypt:32768:8:3"


def _derive(password, salt):
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, n=_N, r=_R, p=_P,
                          maxmem=_MAXMEM, dklen=32)


def hash_password(password):
    salt = secrets.token_bytes(16)
    return f"{_PREFIX}${salt.hex()}${_derive(password, salt).hex()}"


def _parse_hash(stored):
    if not isinstance(stored, str):
        return None
    parts = stored.split("$")
    if len(parts) != 3 or parts[0] != _PREFIX:
        return None
    if len(parts[1]) != 32 or len(parts[2]) != 64:
        return None
    try:
        salt, digest = bytes.fromhex(parts[1]), bytes.fromhex(parts[2])
    except ValueError:
        return None
    if len(salt) != 16 or len(digest) != 32:
        return None
    return salt, digest


def is_password_hash(stored):
    return _parse_hash(stored) is not None


def verify_password(stored, provided):
    parsed = _parse_hash(stored)
    if parsed is None or not isinstance(provided, str):
        return False
    salt, digest = parsed
    return hmac.compare_digest(digest, _derive(provided, salt))
