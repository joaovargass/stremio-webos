"""Export the scheduled task definitions the orchestration app keeps in its own state.

The app stores them in a SQLite file that the app owns, so this module only reads it
(read-only connection) and never selects the webhook token or secret columns. The
result is a stable JSON text that the sync script keeps in the repository.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

STATE_DB = Path.home() / ".t3" / "userdata" / "statev2.sqlite"

# Definition columns only: ids, run counters, next and last run times, and webhook
# credentials are state or secrets, not configuration.
_DEFINITION_COLUMNS = (
    "title",
    "prompt",
    "enabled",
    "schedule_json",
    "thread_mode",
    "runtime_mode",
    "interaction_mode",
    "workspace_strategy_json",
    "model_selection_json",
    "gate_script",
)
_JSON_COLUMNS = ("schedule_json", "workspace_strategy_json", "model_selection_json")


def export_tasks(db_path: Path = STATE_DB) -> str | None:
    """Return the scheduled task definitions as stable JSON text.

    Args:
        db_path: Location of the app state database.

    Returns:
        The JSON text, or None when the database is not readable on this machine.
    """
    if not db_path.is_file():
        return None
    # A read-only URI connection cannot lock or change the app's live database.
    connection = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
    try:
        query = f"SELECT {', '.join(_DEFINITION_COLUMNS)} FROM scheduled_tasks ORDER BY title"
        rows = connection.execute(query).fetchall()
    finally:
        connection.close()
    tasks = []
    for row in rows:
        task = dict(zip(_DEFINITION_COLUMNS, row, strict=True))
        task["enabled"] = bool(task["enabled"])
        for column in _JSON_COLUMNS:
            task[column.removesuffix("_json")] = json.loads(task.pop(column))
        tasks.append(task)
    return json.dumps(tasks, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
