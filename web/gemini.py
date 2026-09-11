"""Gemini-backed extraction for the SSOT pipeline.

One API call handles a whole document — cheaper on free-tier rate limits than
per-sentence calls, and it lets the model use surrounding context when it
decides who owns an item. Callers fall back to the rule engine when this
module reports itself unavailable or a call fails.
"""
import json
import os
import re
import threading
import time
from typing import Any, Dict, List, Optional

from config import TARGET_SYSTEMS

# "gemini-flash-latest" is an alias Google keeps pointing at a current model,
# so it survives model retirements without a code change — older pinned names
# like gemini-2.5-flash now 404 for new API keys even though they still appear
# in models.list(). The pinned names below are fallbacks if the alias moves to
# something unsuitable.
DEFAULT_MODEL = "gemini-flash-latest"
FALLBACK_MODELS = ["gemini-flash-latest", "gemini-3.8-flash", "gemini-3.6-flash"]

CATEGORIES = list(TARGET_SYSTEMS.keys())

_lock = threading.Lock()
_client = None
_active_model: Optional[str] = None
_last_error: Optional[str] = None

SYSTEM_PROMPT = """You extract structured, actionable records from messy construction-project communication (emails, chat messages, meeting minutes, inspection reports).

Return ONLY the project-relevant statements. Ignore greetings, sign-offs, subject lines, pleasantries, and filler.

For each extracted statement assign exactly one category:
- Schedule: delays, date changes, look-ahead plans, lead times
- Cost: claims, surcharges, budget impact, invoices, overtime cost
- Quality: defects, cracks, misalignment, damage, rework, re-inspection
- Task: an action somebody must carry out
- Responsibility: who owns or is accountable for something
- Decision: something approved, confirmed, agreed, or signed off
- Open Point: unresolved questions, pending clarifications, open items

Rules:
- extracted_text must be copied verbatim from the input, as one complete sentence.
- assigned_person must be an exact name from the employee list, or null. Resolve
  references like "Sarah" or "she" to the full name when it is unambiguous.
- related_ifc_object must be an exact ID from the BIM object list, or null.
- actionable_detail is the single key fact: the delay amount, the cost figure,
  the specific defect. Keep it under 60 characters. Use null when there is none.
- confidence is your certainty in the category, from 0.0 to 1.0.
- Split multi-topic sentences into separate records when they carry genuinely
  different categories."""

RESPONSE_SCHEMA = {
    "type": "object",
    "properties": {
        "items": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "extracted_text": {"type": "string"},
                    "category": {"type": "string", "enum": CATEGORIES},
                    "actionable_detail": {"type": "string", "nullable": True},
                    "assigned_person": {"type": "string", "nullable": True},
                    "related_ifc_object": {"type": "string", "nullable": True},
                    "confidence": {"type": "number"},
                },
                "required": ["extracted_text", "category", "confidence"],
            },
        }
    },
    "required": ["items"],
}


def configured() -> bool:
    return bool(os.environ.get("GEMINI_API_KEY", "").strip())


def status() -> Dict[str, Any]:
    with _lock:
        return {
            "configured": configured(),
            "ready": _client is not None,
            "model": _active_model,
            "error": _last_error,
        }


def _get_client():
    """Build the client once. Returns None when the SDK or key is missing."""
    global _client, _last_error
    with _lock:
        if _client is not None:
            return _client
        key = os.environ.get("GEMINI_API_KEY", "").strip()
        if not key:
            _last_error = "GEMINI_API_KEY is not set."
            return None
        try:
            from google import genai

            _client = genai.Client(api_key=key)
            _last_error = None
            return _client
        except ImportError:
            _last_error = "google-genai is not installed. Run: pip install google-genai"
        except Exception as exc:  # noqa: BLE001
            _last_error = f"Could not create Gemini client: {exc}"
        return None


def _candidate_models() -> List[str]:
    configured_model = os.environ.get("GEMINI_MODEL", "").strip()
    ordered = ([configured_model] if configured_model else []) + FALLBACK_MODELS
    seen, out = set(), []
    for m in ordered:
        if m and m not in seen:
            seen.add(m)
            out.append(m)
    return out


def _call(client, prompt: str) -> str:
    """Send one request, trying candidate models until one is accepted."""
    global _active_model, _last_error
    from google.genai import types

    config = types.GenerateContentConfig(
        system_instruction=SYSTEM_PROMPT,
        response_mime_type="application/json",
        response_schema=RESPONSE_SCHEMA,
        temperature=0.1,
    )

    with _lock:
        preferred = _active_model
    models = ([preferred] if preferred else []) + [m for m in _candidate_models() if m != preferred]

    last_exc = None
    for model in models:
        for attempt in range(3):
            try:
                resp = client.models.generate_content(model=model, contents=prompt, config=config)
                with _lock:
                    _active_model, _last_error = model, None
                return resp.text or ""
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
                msg = str(exc).lower()

                # Server-side overload or rate limiting: the same model will
                # likely succeed shortly, so back off and retry before moving on.
                transient = any(t in msg for t in ("503", "unavailable", "high demand", "overloaded", "429", "deadline", "timeout"))
                if transient and attempt < 2:
                    time.sleep(1.5 * (attempt + 1))
                    continue
                break

        msg = str(last_exc).lower()
        # Try the next model only when this one is unavailable to the key;
        # auth and quota failures would fail identically on every model.
        if not any(t in msg for t in ("not found", "not supported", "unsupported", "404", "503", "unavailable", "high demand", "overloaded")):
            break

    with _lock:
        _last_error = str(last_exc) if last_exc else "Unknown Gemini error."
    raise RuntimeError(_last_error)


def _build_prompt(text: str, employees: List[str], ifc_objects: List[str]) -> str:
    emp = ", ".join(employees) if employees else "(none known)"
    ifc = ", ".join(ifc_objects[:120]) if ifc_objects else "(none known)"
    return (
        f"Known employees: {emp}\n"
        f"Known BIM/IFC object IDs: {ifc}\n\n"
        f"Project communication to analyze:\n---\n{text.strip()}\n---"
    )


def _coerce(raw: str, employees: List[str], ifc_objects: List[str]) -> List[Dict[str, Any]]:
    """Parse the model's JSON and harden it against small deviations."""
    if not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        match = re.search(r"\{.*\}", raw, re.S)
        if not match:
            return []
        try:
            data = json.loads(match.group(0))
        except json.JSONDecodeError:
            return []

    records = data.get("items", []) if isinstance(data, dict) else data
    if not isinstance(records, list):
        return []

    emp_lookup = {e.lower(): e for e in employees}
    ifc_lookup = {o.lower(): o for o in ifc_objects}

    out: List[Dict[str, Any]] = []
    for rec in records:
        if not isinstance(rec, dict):
            continue
        text = str(rec.get("extracted_text") or "").strip()
        if len(text) < 10:
            continue

        category = str(rec.get("category") or "").strip()
        if category not in CATEGORIES:
            continue

        def clean(field: str, lookup: Dict[str, str]) -> Optional[str]:
            val = rec.get(field)
            if not val or str(val).lower() in ("null", "none", "n/a", ""):
                return None
            return lookup.get(str(val).strip().lower())

        detail = rec.get("actionable_detail")
        detail = str(detail).strip()[:80] if detail and str(detail).lower() not in ("null", "none", "") else None

        try:
            confidence = max(0.0, min(1.0, float(rec.get("confidence", 0.8))))
        except (TypeError, ValueError):
            confidence = 0.8

        out.append({
            "extracted_text": text + ("" if text.endswith(".") else "."),
            "category": category,
            "actionable_detail": detail,
            "assigned_person": clean("assigned_person", emp_lookup),
            "related_ifc_object": clean("related_ifc_object", ifc_lookup),
            "suggested_target_system": TARGET_SYSTEMS.get(category, category),
            "confidence": round(confidence, 2),
            "method": "gemini",
        })
    return out


def extract(
    text: str,
    known_employees: Optional[List[str]] = None,
    known_ifc_objects: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    """Extract records via Gemini. Raises RuntimeError if unavailable or failing."""
    client = _get_client()
    if client is None:
        raise RuntimeError(_last_error or "Gemini is not configured.")

    employees = known_employees or []
    ifc_objects = known_ifc_objects or []
    raw = _call(client, _build_prompt(text, employees, ifc_objects))
    return _coerce(raw, employees, ifc_objects)
