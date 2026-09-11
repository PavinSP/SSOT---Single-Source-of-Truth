"""FastAPI backend for the SSOT web app.

Wraps the existing extraction pipeline in a REST API and serves the frontend.
State lives in memory for the lifetime of the process, matching the demo
scope of the Streamlit original.
"""
import io
import json
import os
import re
import sys
import threading
import uuid
from collections import OrderedDict
from datetime import datetime
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(BASE_DIR, "web")
sys.path.insert(0, BASE_DIR)


def _load_dotenv() -> None:
    """Read .env into the environment without adding a dependency.

    Must run before config is imported, since that module reads os.environ at
    import time. Existing environment variables always win, so a hosting
    platform's secrets are never overridden by a stray local file.
    """
    path = os.path.join(BASE_DIR, ".env")
    if not os.path.exists(path):
        return
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            key, value = key.strip(), value.strip().strip("'\"")
            if key and key not in os.environ:
                os.environ[key] = value


_load_dotenv()

from config import (  # noqa: E402
    EMPLOYEE_PHONE_NUMBERS,
    TARGET_SYSTEMS,
    TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN,
    TWILIO_WHATSAPP_NUMBER,
)
from web import engine  # noqa: E402

DATASET_PATH = os.path.join(BASE_DIR, "green_tower_office_building_hackathon_dataset.json")
DEFAULT_EMPLOYEES = list(EMPLOYEE_PHONE_NUMBERS.keys())


def _is_real(value: Optional[str]) -> bool:
    """True when a credential is actually filled in.

    Copying .env.example to .env leaves placeholders like
    "your_twilio_account_sid" in place; treating those as configured would make
    the app attempt a doomed send instead of simulating.
    """
    v = (value or "").strip()
    return bool(v) and not v.startswith("your_")


TWILIO_READY = _is_real(TWILIO_ACCOUNT_SID) and _is_real(TWILIO_AUTH_TOKEN)

app = FastAPI(title="SSOT — Single Source of Truth")


# ---------------------------------------------------------------- state ----
class Store:
    def __init__(self) -> None:
        self.session_id = ""
        self.reset()

    def reset(self) -> None:
        self.documents: List[Dict[str, Any]] = []
        self.employees: Dict[str, str] = {}
        self.ifc_objects: List[str] = []
        self.ifc_types: Dict[str, str] = {}
        self.items: List[Dict[str, Any]] = []
        self.activity: List[Dict[str, str]] = []
        self.context_loaded = False
        self.project_name = "No project loaded"
        self.location = ""

    def log(self, message: str) -> None:
        self.activity.insert(0, {"time": datetime.now().strftime("%H:%M:%S"), "message": message})
        del self.activity[60:]

    def employee_names(self) -> List[str]:
        return list(self.employees.keys()) or DEFAULT_EMPLOYEES


# Each browser gets its own workspace, keyed by a cookie, so two people
# demoing the hosted app at once never see each other's items. Kept in memory:
# no database, and it costs nothing on a free tier.
SESSION_COOKIE = "ssot_session"
MAX_SESSIONS = 80

_sessions: "OrderedDict[str, Store]" = OrderedDict()
_sessions_lock = threading.Lock()


def get_store(request: Request) -> Store:
    """Return this browser's workspace, creating it on first request."""
    sid = request.cookies.get(SESSION_COOKIE) or ""
    with _sessions_lock:
        store = _sessions.get(sid)
        if store is None:
            sid = uuid.uuid4().hex
            store = Store()
            _sessions[sid] = store
            # Evict the least recently used workspace to bound memory.
            while len(_sessions) > MAX_SESSIONS:
                _sessions.popitem(last=False)
        else:
            _sessions.move_to_end(sid)
    store.session_id = sid
    return store


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _add_items(
    store: Store, extracted: List[Dict[str, Any]], source_doc: str, source_type: str
) -> List[Dict[str, Any]]:
    created = []
    for item in extracted:
        record = {
            "id": str(uuid.uuid4()),
            "source_doc": source_doc,
            "source_type": source_type,
            "text": item["extracted_text"],
            "actionable_detail": item.get("actionable_detail"),
            "category": item["category"],
            "owner": item["assigned_person"],
            "ifc_object": item["related_ifc_object"],
            "target_system": item.get("suggested_target_system") or item["category"],
            "confidence": item["confidence"],
            "method": item.get("method", "rules"),
            "status": "UNVERIFIED",
            "extraction_time": _now(),
            "approval_time": None,
            "approver": None,
        }
        store.items.append(record)
        created.append(record)
    return created


def _enrich(store: Store, item: Dict[str, Any]) -> Dict[str, Any]:
    out = dict(item)
    out["owner_role"] = store.employees.get(item["owner"] or "", "")
    out["ifc_type"] = store.ifc_types.get(item["ifc_object"] or "", "")
    return out


def _snapshot(store: Store) -> Dict[str, Any]:
    items = [_enrich(store, i) for i in store.items]
    counts = {"UNVERIFIED": 0, "VERIFIED": 0, "REJECTED": 0}
    for i in items:
        counts[i["status"]] = counts.get(i["status"], 0) + 1

    categories: Dict[str, int] = {}
    for i in items:
        categories[i["category"]] = categories.get(i["category"], 0) + 1

    return {
        "project_name": store.project_name,
        "location": store.location,
        "context_loaded": store.context_loaded,
        "documents": len(store.documents),
        "items": items,
        "counts": counts,
        "categories": categories,
        "linked_ifc": sum(1 for i in items if i["ifc_object"]),
        "employees": store.employees or {n: "" for n in DEFAULT_EMPLOYEES},
        "ifc_objects": [{"id": o, "type": store.ifc_types.get(o, "Unknown")} for o in store.ifc_objects],
        "activity": store.activity[:12],
        "target_systems": TARGET_SYSTEMS,
        "ml": engine.ml_status(),
        "ml_installable": engine.transformers_installed(),
        "engine": engine.active_method(),
        "twilio_configured": TWILIO_READY,
        "phone_book": list(EMPLOYEE_PHONE_NUMBERS.keys()),
    }


def _respond(store: Store, response: Response, payload: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Attach the session cookie and return the snapshot (or a wrapped payload)."""
    response.set_cookie(
        SESSION_COOKIE, store.session_id, httponly=True, samesite="lax", max_age=60 * 60 * 12
    )
    snapshot = _snapshot(store)
    if payload is None:
        return snapshot
    return {**payload, "state": snapshot}


# --------------------------------------------------------------- models ----
class AnalyzeRequest(BaseModel):
    text: str
    source_label: Optional[str] = "USER_INPUT"
    source_type: Optional[str] = "MANUAL"


class VerifyRequest(BaseModel):
    category: Optional[str] = None
    owner: Optional[str] = None


class IngestRequest(BaseModel):
    limit: int = 8


# ------------------------------------------------------------- endpoints ----
@app.get("/api/state")
def get_state(response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    return _respond(store, response)


@app.post("/api/ml/load")
def load_ml(response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    if not engine.transformers_installed():
        raise HTTPException(
            400,
            "transformers and torch are not installed. Run: .venv/bin/pip install transformers torch",
        )
    engine.start_ml_loading()
    store.log("Started loading local Hugging Face models.")
    return _respond(store, response)


def _apply_demo_context(store: Store) -> None:
    if not os.path.exists(DATASET_PATH):
        raise HTTPException(404, f"Dataset not found at {DATASET_PATH}")

    with open(DATASET_PATH, "r", encoding="utf-8") as fh:
        data = json.load(fh)

    store.documents = data.get("documents", [])
    store.project_name = data.get("project_name", "Green Tower Office Building")
    store.location = data.get("location", "")
    store.employees = {name: role.upper() for role, name in data.get("employee_directory", {}).items()}

    store.ifc_objects, store.ifc_types = [], {}
    for obj_type, obj_list in data.get("ifc_objects", {}).items():
        clean = obj_type.capitalize().rstrip("s")
        for obj_id in obj_list:
            store.ifc_objects.append(obj_id)
            store.ifc_types[obj_id] = clean

    store.context_loaded = True
    store.log(f"Loaded project context: {len(store.employees)} employees, {len(store.ifc_objects)} IFC objects.")


@app.post("/api/context/demo")
def load_demo_context(response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    _apply_demo_context(store)
    return _respond(store, response)


@app.post("/api/context/ifc")
async def upload_ifc(
    response: Response, file: UploadFile = File(...), store: Store = Depends(get_store)
) -> Dict[str, Any]:
    raw = (await file.read()).decode("utf-8", errors="ignore")
    pattern = re.compile(r"IFC(WALL|DOOR|WINDOW|SPACE)[A-Z]*\s*\([^,]+,[^,]+,\s*'([^']+)'", re.IGNORECASE)

    found: Dict[str, str] = {}
    for match in pattern.finditer(raw):
        name = match.group(2)
        if name and name not in found:
            found[name] = match.group(1).capitalize()

    if not found:
        raise HTTPException(400, "No named walls, doors, windows, or spaces found in that IFC file.")

    store.ifc_objects = list(found.keys())
    store.ifc_types = found
    store.context_loaded = True
    store.log(f"Parsed {len(found)} IFC elements from {file.filename}.")
    return _respond(store, response)


@app.post("/api/analyze")
def analyze(req: AnalyzeRequest, response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    if not req.text.strip():
        raise HTTPException(400, "No text supplied.")

    extracted = engine.extract(
        req.text,
        known_employees=store.employee_names(),
        known_ifc_objects=store.ifc_objects,
    )
    created = _add_items(store, extracted, req.source_label or "USER_INPUT", req.source_type or "MANUAL")
    store.log(f"Extracted {len(created)} items from {req.source_label or 'user input'}.")
    return _respond(store, response, {"created": len(created)})


@app.post("/api/analyze/file")
async def analyze_file(
    response: Response, file: UploadFile = File(...), store: Store = Depends(get_store)
) -> Dict[str, Any]:
    raw = await file.read()
    name = (file.filename or "upload").lower()

    if name.endswith(".pdf"):
        try:
            import PyPDF2

            reader = PyPDF2.PdfReader(io.BytesIO(raw))
            text = "\n".join(page.extract_text() or "" for page in reader.pages)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(400, f"Could not read PDF: {exc}") from exc
    elif name.endswith(".json"):
        try:
            parsed = json.loads(raw.decode("utf-8", errors="ignore"))
        except json.JSONDecodeError as exc:
            raise HTTPException(400, f"Invalid JSON: {exc}") from exc
        if isinstance(parsed, dict) and "documents" in parsed:
            text = "\n".join(d.get("DOCUMENT_TEXT", "") for d in parsed["documents"])
        else:
            text = json.dumps(parsed, indent=2)
    else:
        text = raw.decode("utf-8", errors="ignore")

    if not text.strip():
        raise HTTPException(400, "No readable text found in that file.")

    extracted = engine.extract(
        text,
        known_employees=store.employee_names(),
        known_ifc_objects=store.ifc_objects,
    )
    created = _add_items(store, extracted, file.filename or "UPLOAD", "FILE")
    store.log(f"Extracted {len(created)} items from {file.filename}.")
    return _respond(store, response, {"created": len(created)})


@app.post("/api/ingest/dataset")
def ingest_dataset(
    req: IngestRequest, response: Response, store: Store = Depends(get_store)
) -> Dict[str, Any]:
    """Run the pipeline over the first N documents of the hackathon dataset."""
    if not store.documents:
        _apply_demo_context(store)

    docs = store.documents[: max(1, min(req.limit, len(store.documents)))]
    total = 0
    for doc in docs:
        extracted = engine.extract(
            doc.get("DOCUMENT_TEXT", ""),
            known_employees=store.employee_names(),
            known_ifc_objects=store.ifc_objects,
        )
        total += len(_add_items(store, extracted, doc.get("DOCUMENT_ID", "DOC"), doc.get("SOURCE_TYPE", "UNKNOWN")))

    store.log(f"Ingested {len(docs)} dataset documents — {total} items extracted.")
    return _respond(store, response, {"created": total, "documents": len(docs)})


@app.post("/api/items/{item_id}/verify")
def verify_item(
    item_id: str, req: VerifyRequest, response: Response, store: Store = Depends(get_store)
) -> Dict[str, Any]:
    for item in store.items:
        if item["id"] == item_id:
            if req.category:
                item["category"] = req.category
                item["target_system"] = TARGET_SYSTEMS.get(req.category, req.category)
            if req.owner is not None:
                item["owner"] = None if req.owner in ("", "Unassigned") else req.owner
            item["status"] = "VERIFIED"
            item["approval_time"] = _now()
            item["approver"] = "Human User"
            store.log(f"Verified item → {item['category']} ({item['target_system']}).")
            return _respond(store, response)
    raise HTTPException(404, "Item not found.")


@app.post("/api/items/{item_id}/reject")
def reject_item(item_id: str, response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    for item in store.items:
        if item["id"] == item_id:
            item["status"] = "REJECTED"
            item["approval_time"] = _now()
            item["approver"] = "Human User"
            store.log(f"Rejected {item['category']} item.")
            return _respond(store, response)
    raise HTTPException(404, "Item not found.")


@app.post("/api/items/approve-all")
def approve_all(response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    count = 0
    for item in store.items:
        if item["status"] == "UNVERIFIED":
            item["status"] = "VERIFIED"
            item["approval_time"] = _now()
            item["approver"] = "Demo User"
            count += 1
    store.log(f"Bulk approved {count} items.")
    return _respond(store, response, {"approved": count})


@app.post("/api/items/{item_id}/notify")
def notify(item_id: str, store: Store = Depends(get_store)) -> Dict[str, Any]:
    item = next((i for i in store.items if i["id"] == item_id), None)
    if item is None:
        raise HTTPException(404, "Item not found.")
    if not item["owner"]:
        raise HTTPException(400, "This item has no assigned owner.")

    number = EMPLOYEE_PHONE_NUMBERS.get(item["owner"])
    if not number:
        raise HTTPException(400, f"No phone number on file for {item['owner']}.")

    body = (
        f"Hi {item['owner']},\n\nYou have a new {item['category']} item assigned to you "
        f"for the {store.project_name} project:\n\n\"{item['text']}\"\n\n"
        f"Please review this in the {item['target_system']}."
    )

    if not TWILIO_READY:
        store.log(f"Simulated WhatsApp to {item['owner']} (Twilio not configured).")
        return {"sent": False, "simulated": True, "to": number, "body": body}

    try:
        from twilio.rest import Client
    except ImportError:
        # Credentials are set but the SDK is absent (e.g. the web-only install).
        # Simulating beats failing the request outright.
        store.log(f"Simulated WhatsApp to {item['owner']} (twilio package not installed).")
        return {"sent": False, "simulated": True, "to": number, "body": body}

    try:
        client = Client(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
        message = client.messages.create(from_=TWILIO_WHATSAPP_NUMBER, body=body, to=f"whatsapp:{number}")
        store.log(f"Sent WhatsApp to {item['owner']} (SID {message.sid}).")
        return {"sent": True, "simulated": False, "sid": message.sid, "to": number, "body": body}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"Twilio send failed: {exc}") from exc


@app.post("/api/reset")
def reset(response: Response, store: Store = Depends(get_store)) -> Dict[str, Any]:
    store.reset()  # session_id is set in __init__, so it survives a reset
    store.log("Workspace reset.")
    return _respond(store, response)


@app.get("/api/health")
def health() -> Dict[str, Any]:
    """Liveness probe for hosting platforms."""
    with _sessions_lock:
        active = len(_sessions)
    return {"status": "ok", "sessions": active, "engine": engine.active_method()}


# ---------------------------------------------------------------- static ----
@app.get("/")
def index() -> FileResponse:
    # no-store: the HTML references static assets by mtime-stamped URLs, so it
    # must never be served stale or those stamps go unseen.
    return FileResponse(
        os.path.join(WEB_DIR, "static", "index.html"),
        headers={"Cache-Control": "no-store"},
    )


class _NoCacheStatics(StaticFiles):
    """Serve static files without caching.

    During development an edited app.js or style.css would otherwise keep
    serving from the browser cache, making fixes look like they did nothing.
    """

    def file_response(self, *args: Any, **kwargs: Any) -> Any:
        resp = super().file_response(*args, **kwargs)
        resp.headers["Cache-Control"] = "no-store"
        return resp


app.mount("/static", _NoCacheStatics(directory=os.path.join(WEB_DIR, "static")), name="static")
