"""Shared free/paid pool classification for the subagent cap guard.

One helper decides the pool from the provider instance and the model id, so a launch
and a live child are counted the same way. Free units are the opencode instance with a
model id on the opencode or opencode-go route that ends in ``-free``. Cursor and the
other catalogue accounts are paid.
"""

from __future__ import annotations

import json
from pathlib import Path

FREE_ROUTES = frozenset({"opencode", "opencode-go"})
FREE_MODEL_SUFFIX = "-free"
AUDIT_TITLE_PREFIX = "audit:"
CATALOGUE_PATH = Path(__file__).resolve().with_name("delegate-models.json")
# Always-paid instances from orchestrator_capabilities, including those absent from the JSON table.
EXTRA_PAID_INSTANCES = frozenset({"cursor", "claudeAgent"})


def _text(value: object) -> str:
    """Return a stripped identifier, or empty when the value is not a string."""
    return value.strip() if isinstance(value, str) else ""


def catalogue_paid_instances() -> frozenset[str]:
    """Return paid provider instance ids from the delegate model table plus known extras."""
    accounts: set[str] = set(EXTRA_PAID_INSTANCES)
    try:
        table = json.loads(CATALOGUE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return frozenset(accounts)
    if not isinstance(table, dict):
        return frozenset(accounts)
    for entry in table.values():
        if not isinstance(entry, dict):
            continue
        listed = entry.get("accounts")
        if isinstance(listed, list):
            accounts.update(item for item in listed if isinstance(item, str) and item)
    return frozenset(accounts)


PAID_INSTANCES = catalogue_paid_instances()


def model_from_mapping(mapping: object) -> str:
    """Return a model id stored on a target, thread payload or nested target object."""
    if not isinstance(mapping, dict):
        return ""
    for key in ("model", "modelId", "inheritedModel", "selectedModel"):
        text = _text(mapping.get(key))
        if text:
            return text
    for nested_key in ("target", "modelSelection"):
        nested = mapping.get(nested_key)
        if isinstance(nested, dict):
            found = model_from_mapping(nested)
            if found:
                return found
    return ""


def _loaded_mapping(payload_json: object) -> dict:
    """Return a dict from a T3 payload object or JSON text, or an empty mapping."""
    # SQL payload_json is text; a live child also arrives as an already-parsed object.
    if isinstance(payload_json, dict):
        return payload_json
    if not isinstance(payload_json, str) or not payload_json.strip():
        return {}
    try:
        loaded = json.loads(payload_json)
    except ValueError:
        return {}
    return loaded if isinstance(loaded, dict) else {}


def payload_model(payload_json: object) -> str:
    """Return the model id from a T3 thread payload object or JSON text."""
    return model_from_mapping(_loaded_mapping(payload_json))


def payload_provider(payload_json: object, fallback: object = None) -> str:
    """Return a provider instance id from a T3 thread payload, else the SQL fallback."""
    # The SQL column can be a provider type; the payload holds the instance id.
    return provider_from_mapping(_loaded_mapping(payload_json), fallback)


def _provider_maps(mapping: object) -> list[dict]:
    """Return this mapping and nested target or modelSelection objects."""
    # Breadth from this object so a nested instance id is still collected.
    if not isinstance(mapping, dict):
        return []
    found = [mapping]
    for nested_key in ("target", "modelSelection"):
        nested = mapping.get(nested_key)
        if isinstance(nested, dict):
            found.extend(_provider_maps(nested))
    return found


def provider_from_mapping(mapping: object, fallback: object = None) -> str:
    """Return a provider instance id from a target object, with an optional fallback."""
    # Instance ids at any nesting beat a top-level provider type name.
    maps = _provider_maps(mapping)
    for key in ("providerInstanceId", "provider", "inheritedProviderInstanceId"):
        for item in maps:
            text = _text(item.get(key))
            if text:
                return text
    return _text(fallback)


def is_free_unit(provider: object, model: object) -> bool:
    """Return whether this provider instance and model id consume a free-pool slot.

    Cursor and the other catalogue accounts are paid. A unit is free only when the
    provider or the model route is opencode or opencode-go and the model id ends
    with ``-free`` (for example ``opencode-go/subq-savant-1.4-free``).
    """
    provider_id = _text(provider)
    model_id = _text(model)
    if provider_id in PAID_INSTANCES:
        return False
    route = model_id.split("/", 1)[0] if "/" in model_id else provider_id
    if route not in FREE_ROUTES and provider_id not in FREE_ROUTES:
        return False
    return model_id.endswith(FREE_MODEL_SUFFIX)


def has_audit_title(title: object) -> bool:
    """Return whether a thread title marks an audit unit."""
    return isinstance(title, str) and title.strip().lower().startswith(AUDIT_TITLE_PREFIX)


def target_is_free(target: object) -> bool:
    """Return whether a delegate_task target runs on a free opencode or opencode-go model."""
    if not isinstance(target, dict):
        return False
    return is_free_unit(provider_from_mapping(target), model_from_mapping(target))


def target_is_paid(target: object) -> bool:
    """Return whether a target names a paid instance or a paid model route."""
    # Unknown targets stay out of the audit pool; count_new treats them as paid.
    if not isinstance(target, dict):
        return False
    provider = provider_from_mapping(target)
    model = model_from_mapping(target)
    if provider in PAID_INSTANCES:
        return True
    if not model:
        return False
    return not is_free_unit(provider, model)


def merged_target(entry: object, defaults: object) -> dict:
    """Return target fields from defaults overlaid by the entry's own target."""
    # A batch item may name only the model while the call carries the provider.
    base: dict = {}
    if isinstance(defaults, dict) and isinstance(defaults.get("target"), dict):
        base = dict(defaults["target"])
    if isinstance(entry, dict) and isinstance(entry.get("target"), dict):
        base.update(entry["target"])
    return base
