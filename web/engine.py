"""Extraction engine for the SSOT web app.

Mirrors the pipeline in extractor.py, but keeps the ML models optional and
lazy: the rule-based path answers immediately, and if transformers/torch are
installed a background thread warms the models up and takes over from there.
"""
import os
import re
import sys
import threading
from typing import Any, Dict, List, Optional

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from config import EXTRACTION_RULES, TARGET_SYSTEMS  # noqa: E402
from web import gemini  # noqa: E402

# The keyword lists in config.py are tuned for the dataset's exact phrasing, so
# free-form text misses obvious cases ("keeps responsibility" vs "keep
# responsibility"). These extra stems widen the rule-based path only; config.py
# stays the source of truth for the CLI pipeline in main.py.
_EXTRA_RULES = {
    "Schedule": ["delay", "postponed", "reschedul", "behind schedule", "look-ahead", "lead time", "on hold"],
    "Cost": ["cost", "€", "eur", "invoice", "quote", "price", "variation order", "extra charge"],
    "Quality": ["defect", "damage", "snag", "non-conformance", "rework", "tolerance", "inspection found"],
    "Task": ["please", "action item", "to-do", "follow up", "needs to", "has to", "arrange", "prepare"],
    "Responsibility": ["responsibilit", "owns", "ownership", "in charge", "takes over", "remains with", "handover"],
    "Decision": ["decision", "sign-off", "signed off", "accepted", "rejected the", "we will proceed", "green light"],
    "Open Point": ["unresolved", "still open", "pending", "clarification needed", "tbd", "to be confirmed"],
}

RULES = {cat: list(kws) + _EXTRA_RULES.get(cat, []) for cat, kws in EXTRACTION_RULES.items()}

# --- ML model state (shared across requests) ---
_lock = threading.Lock()
_classifier = None
_qa_extractor = None
_ml_state = "unavailable"  # unavailable | loading | ready | failed
_ml_error: Optional[str] = None


_gemini_failure: Optional[str] = None


def ml_status() -> Dict[str, Any]:
    with _lock:
        return {"state": _ml_state, "error": _ml_error}


def _note_gemini_failure(message: Optional[str]) -> None:
    """Record why a Gemini call fell back, or clear it after a success."""
    global _gemini_failure
    with _lock:
        _gemini_failure = message


def active_method() -> Dict[str, Any]:
    """Which extraction path a new request would take, and why."""
    with _lock:
        failure, ml_state = _gemini_failure, _ml_state

    gem = gemini.status()
    if gem["configured"]:
        method = "gemini"
    elif ml_state == "ready":
        method = "ml"
    else:
        method = "rules"

    return {
        "method": method,
        "gemini": {**gem, "last_failure": failure},
        "ml_state": ml_state,
    }


def transformers_installed() -> bool:
    try:
        import transformers  # noqa: F401
        import torch  # noqa: F401
        return True
    except ImportError:
        return False


def _load_models() -> None:
    """Download + warm the zero-shot and QA pipelines. Runs off the request path."""
    global _classifier, _qa_extractor, _ml_state, _ml_error
    try:
        from transformers import pipeline
        classifier = pipeline("zero-shot-classification", model="valhalla/distilbart-mnli-12-1")
        qa = pipeline("question-answering", model="deepset/minilm-uncased-squad2")
        with _lock:
            _classifier, _qa_extractor = classifier, qa
            _ml_state = "ready"
    except Exception as exc:  # noqa: BLE001 - surfaced to the UI verbatim
        with _lock:
            _ml_state, _ml_error = "failed", str(exc)


def start_ml_loading() -> Dict[str, Any]:
    """Kick off model loading in the background if it isn't already running."""
    global _ml_state
    if not transformers_installed():
        return ml_status()
    with _lock:
        if _ml_state in ("loading", "ready"):
            return {"state": _ml_state, "error": _ml_error}
        _ml_state = "loading"
    threading.Thread(target=_load_models, daemon=True).start()
    return {"state": "loading", "error": None}


# --- Sentence segmentation ---
def split_sentences(text: str) -> List[str]:
    return [s.strip() for s in re.split(r"[\n\.\?!]+", text) if s.strip()]


def _is_noise(sentence: str) -> bool:
    low = sentence.lower()
    return (
        len(sentence) < 15
        or low.startswith("subject:")
        or low.startswith("hi")
        or low.startswith("regards")
    )


def _match_person(sentence_lower: str, employees: List[str]) -> Optional[str]:
    for emp in employees:
        if emp.lower() in sentence_lower:
            return emp
    return None


def _match_ifc(sentence: str, ifc_objects: List[str]) -> Optional[str]:
    for ifc in ifc_objects:
        if re.search(rf"\b{re.escape(ifc)}\b", sentence):
            return ifc
    return None


_QA_QUESTIONS = {
    "Schedule": "What is the delay amount or schedule change?",
    "Cost": "What is the cost or financial impact?",
    "Quality": "What is the defect, blemish, or issue?",
    "Task": "What is the task or action that needs to be done?",
    "Open Point": "What is the open point or unresolved issue?",
}


def _rule_detail(category: str, sentence_lower: str) -> Optional[str]:
    if category == "Schedule":
        m = re.search(r"(\d+\s*(?:working\s*)?(?:days|weeks|months|hrs|hours))", sentence_lower)
        if m:
            return m.group(1)
    elif category == "Cost":
        m = re.search(r"(€\s*[\d.,]+|[\d.,]+\s*€|\d+(?:[.,]\d+)?\s*(?:eur|euros))", sentence_lower)
        if m:
            return m.group(1).strip()
    return None


def _build(sentence: str, category: str, detail, person, ifc, confidence: float, method: str) -> Dict[str, Any]:
    return {
        "extracted_text": sentence + ("" if sentence.endswith(".") else "."),
        "category": category,
        "actionable_detail": detail,
        "assigned_person": person,
        "related_ifc_object": ifc,
        "suggested_target_system": TARGET_SYSTEMS.get(category, category),
        "confidence": round(confidence, 2),
        "method": method,
    }


def extract(
    text: str,
    known_employees: Optional[List[str]] = None,
    known_ifc_objects: Optional[List[str]] = None,
) -> List[Dict[str, Any]]:
    """Extract categorized items.

    Order of preference: Gemini, then local ML models, then keyword rules. A
    Gemini failure (quota, network, bad key) degrades to the next available
    path rather than surfacing an error, so the demo never hard-stops.
    """
    employees = known_employees or []
    ifc_objects = known_ifc_objects or []

    if gemini.configured():
        try:
            items = gemini.extract(text, employees, ifc_objects)
            if items:
                _note_gemini_failure(None)
                return items
            # An empty result on substantial text usually means a truncated or
            # malformed response rather than genuinely nothing to extract, so
            # give the local paths a chance instead of returning nothing.
            if len(text.strip()) < 200:
                _note_gemini_failure(None)
                return items
        except Exception as exc:  # noqa: BLE001 - fall through to local paths
            _note_gemini_failure(str(exc))

    with _lock:
        classifier, qa_extractor = _classifier, _qa_extractor

    items: List[Dict[str, Any]] = []
    categories = list(TARGET_SYSTEMS.keys())

    for sentence in split_sentences(text):
        if _is_noise(sentence):
            continue

        low = sentence.lower()
        person = _match_person(low, employees)
        ifc = _match_ifc(sentence, ifc_objects)

        if classifier is not None:
            result = classifier(sentence, categories)
            category, score = result["labels"][0], result["scores"][0]
            if score <= 0.25:
                continue

            detail = None
            question = _QA_QUESTIONS.get(category)
            if qa_extractor is not None and question:
                try:
                    ans = qa_extractor(question=question, context=sentence)
                    if ans["score"] > 0.05:
                        detail = ans["answer"]
                except Exception:  # noqa: BLE001 - detail is best-effort
                    pass
            if detail is None:
                detail = _rule_detail(category, low)

            items.append(_build(sentence, category, detail, person, ifc, score, "ml"))
        else:
            # Score every category rather than taking the first dict hit, so a
            # sentence like "the delay will add €1,200" lands on Cost, not
            # Schedule. Longer keywords are more specific, so they weigh more.
            best_category, best_hits = None, 0.0
            for category, keywords in RULES.items():
                hits = sum(len(k) for k in keywords if k.lower() in low)
                if hits > best_hits:
                    best_category, best_hits = category, hits

            if best_category:
                detail = _rule_detail(best_category, low)
                # More keyword evidence reads as a slightly more confident match.
                confidence = min(0.85, 0.55 + best_hits / 120)
                items.append(_build(sentence, best_category, detail, person, ifc, confidence, "rules"))

    return items
