# 🏗️ Single Source of Truth (SSOT)
### AI-powered triage for messy construction-project communication

Built at the **ConStructAI Hackathon**, hosted by [CAIRO.thws](https://www.thws.de) (Center for Artificial Intelligence and Robotics, Technische Hochschule Würzburg-Schweinfurt) in Würzburg, Germany — 2026. Read the official event announcement [here](https://www.thws.de/service/news-presse/pressearchiv/thema/bauwesen-neu-denken-mit-kuenstlicher-intelligenz-einladung-fuer-hackerinnen-hacker-und-gaeste-zum-ha/).

---

## 📌 The Problem

Construction projects run on a chaotic mix of emails, WhatsApp/chat messages, and handwritten meeting notes. Buried inside that noise are the things that actually keep a project moving — delayed deliveries, cost claims, quality defects, task assignments, decisions — but none of it is structured, searchable, or connected to the systems (schedules, cost control, task boards) that teams rely on. Today, someone has to manually read every message and re-type the relevant bits into the right tool. It's slow and error-prone, and things fall through the cracks.

Our challenge statement, set by **Prof. Christian Hofmann**, was direct:

> Build a system that intercepts this unstructured conversational chaos, automatically categorizes it (tasks, costs, schedules, quality, decisions...), and prepares it for a seamless, one-click update into project management systems.

## 💡 Our Solution

**SSOT** turns free-text project communication into a verified, categorized, routable record — with a human always in the loop before anything gets acted on.

```mermaid
flowchart LR
    A["Unstructured input\n(emails / chats / notes)"] --> B["AI Classification\nZero-shot ML + QA extraction"]
    B --> C["Entity Linking\nEmployee directory + IFC/BIM objects"]
    C --> D["Unverified Buffer\n(safety gate)"]
    D -- "Human review" --> E["Verified Record"]
    E --> F["Routed to target system\nSchedule / Cost / Task / QA / Issue Log"]
    E --> G["WhatsApp notification\nto assigned owner"]
```

1. **Ingest** — paste free text, upload a `.txt` / `.pdf` / `.json` file, or load the hackathon demo dataset.
2. **Classify** — a zero-shot ML classifier assigns each sentence to one of seven project categories, and a question-answering model pulls out the actionable detail (e.g. *"3 working days"*, *"€1,200"*, *"hairline crack"*).
3. **Link entities** — the sentence is cross-referenced against a known employee directory and a set of **IFC/BIM objects** (walls, doors, windows, spaces) parsed directly from uploaded `.ifc` files, so an extraction can be tied to *who* owns it and *which building element* it's about.
4. **Hold for verification** — every extraction lands in an **UNVERIFIED** buffer. Nothing is trusted automatically.
5. **One-click approve & route** — a human reviews, corrects the category/owner if needed, and approves. The item is instantly routed to its target system (Schedule Board, Cost Control, QA/QC Log, Task Management, Responsibility Matrix, Decision Register, Issue Log) and, optionally, triggers a WhatsApp notification to the assigned owner via Twilio.

## ✨ Key Features

- **Zero-shot classification** across 7 construction-domain categories — no labeled training data needed (`valhalla/distilbart-mnli-12-1`)
- **Automatic detail extraction** via a question-answering model (`deepset/minilm-uncased-squad2`) — pulls the specific delay, cost, or defect out of a sentence
- **Graceful rule-based fallback** — if `transformers`/`torch` aren't installed, the pipeline falls back to keyword-matching so the app still runs
- **Live IFC/BIM parsing** — upload a real `.ifc` file and the app extracts named walls, doors, windows, and spaces on the fly for entity linking
- **Human-in-the-loop verification queue** — a safety buffer so AI output never reaches a system of record unverified, with bulk-approve for speed
- **Categorized views** — verified items auto-organized by category or by assigned person, with a full audit trail (extraction time, verifier, confidence)
- **One-click WhatsApp routing** — verified, owned items can trigger an automated WhatsApp message to the responsible person via Twilio
- **Offline evaluation pipeline** — a CLI mode scores the extractor's recall against a labeled hackathon dataset

## 🖥️ App Walkthrough (Streamlit)

| Screen | Purpose |
|---|---|
| **1. Project Dashboard** | Live counts of documents, extractions, unverified/verified items, linked IFC elements, plus a category breakdown and activity feed |
| **2. Input Custom Text** | Paste text or upload a file/IFC model; runs the extraction pipeline and populates the verification queue |
| **3. AI Extraction Results** | Raw AI output with confidence scores, detected owner, and linked IFC object |
| **4. Verification Queue** | Human review — approve, reassign category/owner, reject, or bulk-approve |
| **5. Categorized Lists** | Final verified records grouped by category or owner, each with an audit trail and a WhatsApp notify button |

## 🛠️ Tech Stack

| Layer | Technology |
|---|---|
| UI | [Streamlit](https://streamlit.io) |
| NLP — classification | Hugging Face `transformers` — zero-shot classification pipeline |
| NLP — detail extraction | Hugging Face `transformers` — extractive question-answering pipeline |
| BIM data | IFC file parsing (STEP format) via regex extraction |
| Notifications | [Twilio](https://www.twilio.com/) WhatsApp API |
| File ingestion | `PyPDF2` for PDF text extraction |

## 📂 Project Structure

```
Hackathon/
├── app.py                                          # Streamlit UI (5-screen SSOT workflow)
├── main.py                                         # CLI: run extraction + evaluation over the full dataset
├── config.py                                       # Category rules, target-system mapping, Twilio config
├── data_loader.py                                  # Loads the hackathon JSON dataset
├── extractor.py                                    # Core AI pipeline: classify + extract + link entities
├── evaluator.py                                    # Recall/accuracy scoring against labeled expectations
├── green_tower_office_building_hackathon_dataset.json   # Provided hackathon dataset (docs, employees, IFC objects, expected extractions)
├── buerogebaeude.ifc                               # Sample real-world IFC/BIM model
├── einfamilienhaus.ifc                             # Sample real-world IFC/BIM model
├── Elektro_Kirehubergasse_aligned.ifc               # Sample real-world IFC/BIM model
└── requirements.txt
```

## 🚀 Getting Started

### Prerequisites
- Python 3.8+
- ~2 GB free disk space (first run downloads the ML models from Hugging Face)

### Installation
```bash
git clone https://github.com/Prethe21/Hackathon.git
cd Hackathon
pip install -r requirements.txt
```

### Configure WhatsApp notifications (optional)
Copy `.env.example` to `.env` and fill in your own [Twilio](https://www.twilio.com/) credentials, then export them before running:
```bash
export TWILIO_ACCOUNT_SID=your_twilio_account_sid
export TWILIO_AUTH_TOKEN=your_twilio_auth_token
export TWILIO_WHATSAPP_NUMBER=whatsapp:+14155238886
```
This step is optional — the app runs fully without it; only the "Auto-Send WhatsApp" button requires it.

### Run the interactive app
```bash
streamlit run app.py
```

### Run the offline evaluation pipeline
Scores the extractor's recall (category / owner / IFC-object match) against the labeled hackathon dataset:
```bash
python main.py
```

## 📊 Evaluation

`evaluator.py` compares AI predictions against the dataset's `EXPECTED_EXTRACTIONS` and reports:
- **Category match rate** — did the AI assign the right category?
- **Assigned-person match rate** — was the right owner identified?
- **Related IFC-object match rate** — was the extraction linked to the correct BIM element?
- **Per-category accuracy breakdown** (Schedule, Cost, Quality, Task, Responsibility, Decision, Open Point)

## 🙌 Team & Acknowledgments

Built in under 6 hours by:

**Prethebha Muthukumaran**, Pavin Sumathi Palanichamy, Anshita Ramayanam, Lavanya Nagaraj, Shehariyar Firdous Shaikh, Mada Sai Surya — together with our civil engineering teammates.

Special thanks to:
- **Prof. Christian Hofmann** — for the challenge statement and construction-domain guidance throughout the build
- **Prof. Dr. Ivan Yamshchikov** — for organizing ConStructAI and bridging AI with civil engineering
- **Riedel Bau Firmengruppe, open.bydata, Julius Berger International GmbH** — for the real-world challenges that shaped this space

---

*Prototype built for hackathon demonstration purposes — model confidence thresholds, entity lists, and target-system mappings are configured in `config.py` and intended to be adapted per project.*
