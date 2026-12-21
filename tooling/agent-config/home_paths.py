"""Replace the local home directory with a placeholder in versioned copies."""

from __future__ import annotations

import re
from pathlib import Path

PLACEHOLDER = "__LG_TV_HOME__"
SLUG_PLACEHOLDER = "__LG_TV_HOME_SLUG__"


def home_path() -> str:
    """Return the current user home directory as text."""
    # Path.home follows HOME, which tests may point at a private tmp tree
    return str(Path.home())


def _slug(home: str) -> str:
    """Return the dashed form of the home directory used in per-project folder names."""
    # Session folders replace every non-alphanumeric character of a path with a dash
    return re.sub(r"[^A-Za-z0-9]", "-", home)


def collapse_home(payload: bytes, home: str | None = None) -> bytes:
    """Replace the home directory in payload with PLACEHOLDER.

    Args:
        payload: File bytes that may contain an absolute home path.
        home: Directory to replace; defaults to the current home.

    Returns:
        Payload with each home prefix swapped for PLACEHOLDER.

    Raises:
        ValueError: The home directory is empty or a single character.
    """
    text = home if home is not None else home_path()
    # A one-character home would rewrite almost every file
    if len(text) < 2:
        raise ValueError("home path is too short to substitute")
    plain = payload.replace(text.encode(), PLACEHOLDER.encode())
    return plain.replace(_slug(text).encode(), SLUG_PLACEHOLDER.encode())


def expand_home(payload: bytes, home: str | None = None) -> bytes:
    """Replace PLACEHOLDER in payload with the home directory.

    Args:
        payload: File bytes that may contain PLACEHOLDER.
        home: Directory to insert; defaults to the current home.

    Returns:
        Payload with each PLACEHOLDER swapped for the home directory.
    """
    # Live files keep the real home path so installed copies stay byte-identical
    text = home if home is not None else home_path()
    plain = payload.replace(PLACEHOLDER.encode(), text.encode())
    return plain.replace(SLUG_PLACEHOLDER.encode(), _slug(text).encode())


def contains_home(payload: bytes, home: str | None = None) -> bool:
    """Return True when payload still holds the absolute home directory."""
    # Versioned copies must not keep the machine home path after collapse
    text = home if home is not None else home_path()
    return text.encode() in payload or _slug(text).encode() in payload


def synced_for_mode(repo: Path, live: Path, mode: str) -> bool:
    """Return True when repo and live match after home placeholder translation."""
    if repo.is_symlink() or live.is_symlink() or not repo.is_file() or not live.is_file():
        return False
    # Pull stores the placeholder; check and install compare the expanded live bytes
    if mode == "pull":
        return collapse_home(live.read_bytes()) == repo.read_bytes()
    return expand_home(repo.read_bytes()) == live.read_bytes()
