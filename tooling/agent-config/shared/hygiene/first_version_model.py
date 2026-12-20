"""Shared types for the first-version document checker."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class Hit:
    """One first-version violation found in a canonical document."""

    file: str
    line: int
    rule: str
    text: str


class CheckerError(Exception):
    """Invalid input or operational failure (exit code 2, not a rule hit)."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message
