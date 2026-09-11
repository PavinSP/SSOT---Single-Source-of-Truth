# SSOT Web App — Setup & Deployment

The web app (`web/`) wraps the existing extraction pipeline in a FastAPI
backend with a custom frontend. The original Streamlit app (`app.py`) and CLI
(`main.py`) are untouched and still work.

## 1. Run locally

```bash
./run_web.sh
```

Then open <http://localhost:8000>.

## 2. Add your Gemini API key

Extraction works out of the box with keyword rules. Adding a key upgrades it
to real AI classification.

1. Get a free key at <https://aistudio.google.com/apikey>
2. Create `.env` in this directory (it is gitignored):

```bash
cp .env.example .env
```

3. Put your key in it:

```
GEMINI_API_KEY=your_actual_key_here
```

4. Restart the server. The sidebar should read **Gemini AI**.

Nothing else changes — no models to download, no extra memory.

## 3. Try it

On **2. Input & Ingest**, click **Load hackathon context** first (this
populates the employee directory and BIM objects used for entity linking),
then pick one of the two built-in examples:

- **Messy site chat** — lowercase, first names only, shorthand figures, no
  category keywords. This is the one that shows what AI extraction adds:
  first names resolve to directory entries, `W-18` and `WIN-11` link to BIM
  objects, "3.5k over" reads as a cost, and an unowned roof detail is raised
  as an Open Point.
- **Formal email** — a well-structured project email covering all seven
  categories. Stable output, good for a predictable walkthrough.

Extracted items land in **4. Verification Queue** as UNVERIFIED. Correct a
category or owner, approve or reject, then see the routed records in
**5. Categorized Lists**.

Note that AI output varies slightly between runs, so item counts will not be
identical each time. The formal email is the more repeatable of the two.

To show the contrast, rename `.env` to `.env.off` and restart: the same text
drops to a couple of rough matches via keyword rules. Rename it back to
restore Gemini.

## 4. Extraction engine priority

The app picks the best available engine per request:

| Priority | Engine | When it's used |
|---|---|---|
| 1 | **Gemini API** | `GEMINI_API_KEY` is set |
| 2 | **Local ML** | transformers + torch installed and loaded |
| 3 | **Keyword rules** | always available, no setup |

If a Gemini call fails (bad key, quota, no network), the request silently
falls back to rules and the sidebar reports why. The app never hard-fails on a
missing or broken API key.

To use the local ML models instead:

```bash
.venv/bin/pip install transformers torch
```

Then `POST /api/ml/load` to load them. Note this downloads ~2 GB and needs
well over 512 MB RAM, so it is unsuitable for free hosting — and Gemini
classifies better anyway. The local path exists mainly as an offline fallback;
there is deliberately no UI button for it.

## 5. Deploy free on Hugging Face Spaces

1. Create a Space at <https://huggingface.co/new-space>, choosing **Docker →
   Blank**.
2. Push these files to the Space repo:

```
Dockerfile
requirements-web.txt
config.py
green_tower_office_building_hackathon_dataset.json
web/
```

3. In **Settings → Variables and secrets**, add a secret:
   - Name: `GEMINI_API_KEY`
   - Value: your key

4. The Space builds and serves on port 7860 automatically.

**Never commit `.env`.** It is gitignored here; on the Space, the key lives in
the secrets panel instead.

### Why Spaces over Render/Vercel

- Genuinely free with no credit card, and no spin-down between visits
- 16 GB RAM on the free CPU tier
- Native Docker support, so FastAPI runs unmodified

Render's free tier sleeps after 15 minutes idle (~50 s cold start). Vercel
would need the app restructured into serverless functions, and in-memory
sessions would not survive between requests.

## 6. Multi-user sessions

Each browser gets an isolated workspace via an `ssot_session` cookie, so
several people can demo the hosted app simultaneously without seeing each
other's items. Sessions live in memory, capped at 80 (least-recently-used is
evicted), and clear on restart — no database required.

## 7. API reference

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/state` | Full workspace snapshot |
| GET | `/api/health` | Liveness probe + active engine |
| POST | `/api/analyze` | Extract from pasted text |
| POST | `/api/analyze/file` | Extract from `.txt` / `.pdf` / `.json` |
| POST | `/api/context/demo` | Load the hackathon dataset context |
| POST | `/api/context/ifc` | Parse an uploaded `.ifc` model |
| POST | `/api/ingest/dataset` | Batch-run over N dataset documents |
| POST | `/api/items/{id}/verify` | Approve, with optional recategorization |
| POST | `/api/items/{id}/reject` | Reject an item |
| POST | `/api/items/approve-all` | Bulk approve the queue |
| POST | `/api/items/{id}/notify` | WhatsApp the owner (simulated w/o Twilio) |
| POST | `/api/reset` | Clear this session's workspace |

Interactive docs are at `/docs` when the server is running.
