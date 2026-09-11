// Client-side extraction engine: the Python pipeline ported to the browser.
// Gemini is called directly over REST; if that fails, the keyword rules take
// over so the page always produces something.

const CATEGORIES = ["Schedule", "Cost", "Quality", "Task", "Responsibility", "Decision", "Open Point"];

const TARGET_SYSTEMS = {
  Schedule: "Schedule Board",
  Cost: "Cost Control",
  Quality: "QA/QC Log",
  Task: "Task Management",
  Responsibility: "Responsibility Matrix",
  Decision: "Decision Register",
  "Open Point": "Issue Log",
};

// Mirrors web/engine.py: config.py's stems plus wider ones, since free text
// says "keeps responsibility" where the dataset says "keep responsibility".
const RULES = {
  Schedule: ["delayed", "slipped", "moved", "revised slot", "follow-up inspection date", "delay", "postponed", "reschedul", "behind schedule", "look-ahead", "lead time", "on hold"],
  Cost: ["claim", "surcharge", "overtime cost", "budget", "add roughly", "cost", "€", "eur", "invoice", "quote", "price", "variation order", "extra charge"],
  Quality: ["noted a", "crack", "misaligned", "blemish", "surface issue", "finish requirement", "re-inspection", "defect", "damage", "snag", "non-conformance", "rework", "tolerance"],
  Task: ["should", "must arrange", "needs to close", "coordinate", "update", "please", "action item", "to-do", "follow up", "needs to", "has to", "arrange", "prepare"],
  Responsibility: ["responsible", "assigned", "keep responsibility", "responsibilit", "owns", "ownership", "in charge", "takes over", "remains with", "handover"],
  Decision: ["approved", "confirmed", "agreed", "can be used", "decision", "sign-off", "signed off", "accepted", "we will proceed", "green light"],
  "Open Point": ["open point", "unresolved", "still open", "pending", "clarification needed", "tbd", "to be confirmed"],
};

const SYSTEM_PROMPT = `You extract structured, actionable records from messy construction-project communication (emails, chat messages, meeting minutes, inspection reports).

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
  different categories.`;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          extracted_text: { type: "string" },
          category: { type: "string", enum: CATEGORIES },
          actionable_detail: { type: "string", nullable: true },
          assigned_person: { type: "string", nullable: true },
          related_ifc_object: { type: "string", nullable: true },
          confidence: { type: "number" },
        },
        required: ["extracted_text", "category", "confidence"],
      },
    },
  },
  required: ["items"],
};

const MODELS = ["gemini-flash-latest", "gemini-3.8-flash", "gemini-3.6-flash"];
let activeModel = null;

// Turn an API error into something a demo audience can act on. The free tier
// allows only ~20 requests per day per project, and that quota is shared by
// every key in the project — so a second key does not reset it.
function friendlyError(status, detail) {
  let message = "";
  try {
    message = JSON.parse(detail)?.error?.message || "";
  } catch {
    message = detail.slice(0, 160);
  }

  if (status === 429) {
    const retry = message.match(/retry in ([\d.]+)s/i);
    return retry
      ? `Gemini free-tier quota reached (about 20 requests/day per project). Retry in ~${Math.ceil(Number(retry[1]))}s.`
      : "Gemini free-tier quota reached (about 20 requests/day per project). It resets daily.";
  }
  if (status === 400 && /api key not valid/i.test(message)) {
    return "That API key was rejected. Check it at aistudio.google.com/apikey.";
  }
  if (status === 403) return "This API key is not authorised for the Gemini API.";
  if (status === 404) return `Model unavailable to this key. ${message.slice(0, 120)}`;
  return `${status}: ${message.slice(0, 160)}`;
}

// ------------------------------------------------------------------ gemini --
async function callGemini(apiKey, text, employees, ifcObjects) {
  const prompt =
    `Known employees: ${employees.join(", ") || "(none known)"}\n` +
    `Known BIM/IFC object IDs: ${ifcObjects.join(", ") || "(none known)"}\n\n` +
    `Project communication to analyze:\n---\n${text.trim()}\n---`;

  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: RESPONSE_SCHEMA,
    },
  };

  const order = activeModel ? [activeModel, ...MODELS.filter((m) => m !== activeModel)] : MODELS;
  let lastError = null;
  let lastStatus = 0;

  for (const model of order) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify(body),
          }
        );
      } catch (err) {
        // Network-level failure (offline, DNS, CORS) — no response to inspect.
        lastError = new Error(`Network error reaching Gemini: ${err.message}`);
        break;
      }

      if (res.ok) {
        const data = await res.json();
        const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        activeModel = model;
        return { raw, model };
      }

      const detail = await res.text().catch(() => "");
      lastError = new Error(friendlyError(res.status, detail));

      lastStatus = res.status;

      // 503 clears on its own; retry the same model. A 429 is a daily cap, so
      // retrying in-page just burns time — fall through to the rules instead.
      if (res.status === 503 && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      break;
    }

    // Another model only helps when this one is unavailable to the key; a
    // quota or auth failure would repeat identically on every model.
    if (![404, 503].includes(lastStatus)) break;
  }

  throw lastError || new Error("Gemini call failed.");
}

function coerce(raw, employees, ifcObjects) {
  if (!raw || !raw.trim()) return [];

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return [];
    try {
      data = JSON.parse(match[0]);
    } catch {
      return [];
    }
  }

  const records = Array.isArray(data) ? data : data?.items;
  if (!Array.isArray(records)) return [];

  const empLookup = new Map(employees.map((e) => [e.toLowerCase(), e]));
  const ifcLookup = new Map(ifcObjects.map((o) => [o.toLowerCase(), o]));
  const isBlank = (v) => !v || ["null", "none", "n/a", ""].includes(String(v).toLowerCase());

  const out = [];
  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    const text = String(rec.extracted_text || "").trim();
    if (text.length < 10) continue;
    if (!CATEGORIES.includes(rec.category)) continue;

    let confidence = Number(rec.confidence);
    if (!Number.isFinite(confidence)) confidence = 0.8;
    confidence = Math.max(0, Math.min(1, confidence));

    out.push({
      extracted_text: text.endsWith(".") ? text : text + ".",
      category: rec.category,
      actionable_detail: isBlank(rec.actionable_detail) ? null : String(rec.actionable_detail).trim().slice(0, 80),
      assigned_person: isBlank(rec.assigned_person) ? null : empLookup.get(String(rec.assigned_person).trim().toLowerCase()) || null,
      related_ifc_object: isBlank(rec.related_ifc_object) ? null : ifcLookup.get(String(rec.related_ifc_object).trim().toLowerCase()) || null,
      suggested_target_system: TARGET_SYSTEMS[rec.category] || rec.category,
      confidence: Math.round(confidence * 100) / 100,
      method: "gemini",
    });
  }
  return out;
}

// ------------------------------------------------------------------- rules --
function ruleDetail(category, low) {
  if (category === "Schedule") {
    const m = low.match(/(\d+\s*(?:working\s*)?(?:days|weeks|months|hrs|hours))/);
    if (m) return m[1];
  } else if (category === "Cost") {
    const m = low.match(/(€\s*[\d.,]+|[\d.,]+\s*€|[\d.,]+\s*k\b|\d+(?:[.,]\d+)?\s*(?:eur|euros))/);
    if (m) return m[1].trim();
  }
  return null;
}

function extractWithRules(text, employees, ifcObjects) {
  // Split on sentence enders, but not on a period between digits — otherwise
  // "3.5k over budget" breaks into two fragments and the figure is lost. A
  // sentinel stands in for the decimal point across the split, then is undone.
  const sentences = text
    .replace(/(\d)\.(\d)/g, "$1\u0000$2")
    .split(/[\n.?!]+/)
    .map((s) => s.replace(/\u0000/g, ".").trim())
    .filter(Boolean);
  const out = [];

  for (const sentence of sentences) {
    const low = sentence.toLowerCase();
    if (sentence.length < 15 || low.startsWith("subject:") || low.startsWith("hi") || low.startsWith("regards")) continue;

    const person = employees.find((e) => low.includes(e.toLowerCase())) || null;
    const ifc = ifcObjects.find((o) => new RegExp(`\\b${o.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(sentence)) || null;

    // Score every category and take the strongest, so "the delay adds €1,200"
    // lands on Cost rather than whichever category is checked first.
    let best = null;
    let bestScore = 0;
    for (const [category, keywords] of Object.entries(RULES)) {
      const score = keywords.reduce((sum, k) => (low.includes(k.toLowerCase()) ? sum + k.length : sum), 0);
      if (score > bestScore) {
        best = category;
        bestScore = score;
      }
    }
    if (!best) continue;

    out.push({
      extracted_text: sentence.endsWith(".") ? sentence : sentence + ".",
      category: best,
      actionable_detail: ruleDetail(best, low),
      assigned_person: person,
      related_ifc_object: ifc,
      suggested_target_system: TARGET_SYSTEMS[best] || best,
      confidence: Math.min(0.85, 0.55 + bestScore / 120),
      method: "rules",
    });
  }
  return out;
}

// ------------------------------------------------------------------ public --
export async function extract(text, { apiKey, employees = [], ifcObjects = [] } = {}) {
  if (apiKey) {
    try {
      const { raw, model } = await callGemini(apiKey, text, employees, ifcObjects);
      const items = coerce(raw, employees, ifcObjects);
      if (items.length) return { items, method: "gemini", model, error: null };
      if (text.trim().length < 200) return { items, method: "gemini", model, error: null };
      // Empty result on substantial text suggests a truncated response.
    } catch (err) {
      return {
        items: extractWithRules(text, employees, ifcObjects),
        method: "rules",
        model: null,
        error: err.message,
      };
    }
  }

  return {
    items: extractWithRules(text, employees, ifcObjects),
    method: "rules",
    model: null,
    error: null,
  };
}

export { CATEGORIES, TARGET_SYSTEMS };
