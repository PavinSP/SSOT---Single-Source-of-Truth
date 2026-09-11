// SSOT — static build. All state lives in this page; extraction calls Gemini
// directly from the browser. No backend.
import { extract, CATEGORIES, TARGET_SYSTEMS } from "./engine.js";

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

const KEY_STORAGE = "ssot_gemini_key";
let SCREEN = "dashboard";
let CAT_FILTER = "All";
let GROUP_MODE = "category";
let CONTEXT = { employees: {}, ifc: {}, documents: [], project_name: "Green Tower Office Building", location: "" };

// Shaped like the server's snapshot so the shared render code works unchanged.
let STATE = null;

function blankState() {
  return {
    project_name: CONTEXT.project_name,
    location: CONTEXT.location,
    documents: CONTEXT.documents.length,
    items: [],
    counts: { UNVERIFIED: 0, VERIFIED: 0, REJECTED: 0 },
    categories: {},
    linked_ifc: 0,
    employees: CONTEXT.employees,
    ifc_objects: Object.entries(CONTEXT.ifc).map(([id, type]) => ({ id, type })),
    activity: [],
    target_systems: TARGET_SYSTEMS,
    engine: { method: "rules", gemini: { configured: false, model: null, last_failure: null }, ml_state: "unavailable" },
    ml: { state: "unavailable", error: null },
    ml_installable: false,
    twilio_configured: false,
    phone_book: [],
  };
}

const SCREEN_META = {
  dashboard: ["Project Dashboard", "High-level overview of communication flowing into project systems."],
  input: ["Input & Ingest", "Feed the pipeline: paste text or batch-ingest the bundled sample documents."],
  results: ["AI Extraction Results", "Raw model output with confidence, detected owner, and linked BIM element."],
  queue: ["Verification Queue", "Human-in-the-loop review. Correct the category or owner, then approve."],
  lists: ["Categorized Lists", "Verified records organized by category or by assigned person."],
};

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const catClass = (c) => "c-" + String(c).replace(/\s+/g, "");

const METHOD_LABELS = { gemini: "Gemini AI", ml: "ML model", rules: "keyword rules" };

function engineLabel() {
  return apiKey() ? "Gemini AI" : "keyword rules";
}

function apiKey() {
  try {
    return localStorage.getItem(KEY_STORAGE) || "";
  } catch {
    return "";
  }
}

function log(message) {
  STATE.activity.unshift({ time: new Date().toLocaleTimeString("en-GB"), message });
  STATE.activity.length = Math.min(STATE.activity.length, 60);
}

function recount() {
  const counts = { UNVERIFIED: 0, VERIFIED: 0, REJECTED: 0 };
  const categories = {};
  for (const i of STATE.items) {
    counts[i.status] = (counts[i.status] || 0) + 1;
    categories[i.category] = (categories[i.category] || 0) + 1;
  }
  STATE.counts = counts;
  STATE.categories = categories;
  STATE.linked_ifc = STATE.items.filter((i) => i.ifc_object).length;
  STATE.engine.gemini.configured = Boolean(apiKey());
  STATE.engine.method = apiKey() ? "gemini" : "rules";
}

function addItems(extracted, sourceDoc, sourceType) {
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  for (const item of extracted) {
    STATE.items.push({
      id: crypto.randomUUID(),
      source_doc: sourceDoc,
      source_type: sourceType,
      text: item.extracted_text,
      actionable_detail: item.actionable_detail,
      category: item.category,
      owner: item.assigned_person,
      owner_role: CONTEXT.employees[item.assigned_person] || "",
      ifc_object: item.related_ifc_object,
      ifc_type: CONTEXT.ifc[item.related_ifc_object] || "",
      target_system: item.suggested_target_system || item.category,
      confidence: item.confidence,
      method: item.method,
      status: "UNVERIFIED",
      extraction_time: now,
      approval_time: null,
      approver: null,
    });
  }
  recount();
}

function toast(title, body = "", kind = "") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.innerHTML = `<b>${esc(title)}</b>${body ? `<small>${esc(body)}</small>` : ""}`;
  $("#toasts").append(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity .25s";
    setTimeout(() => el.remove(), 260);
  }, 4200);
}

function apply() {
  recount();
  render();
}

// ------------------------------------------------------------- navigation --
function go(screen) {
  SCREEN = screen;
  $$(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.screen === screen));
  $$(".screen").forEach((s) => s.classList.add("hidden"));
  $(`#screen-${screen}`).classList.remove("hidden");
  const [t, s] = SCREEN_META[screen];
  $("#screen-title").textContent = t;
  $("#screen-sub").textContent = s;
  $("#scroll").scrollTop = 0;
  render();
}

// ---------------------------------------------------------------- render --
function render() {
  if (!STATE) return;
  const items = STATE.items;
  const unverified = items.filter((i) => i.status === "UNVERIFIED");
  const verified = items.filter((i) => i.status === "VERIFIED");

  const setBadge = (sel, n) => {
    const el = $(sel);
    el.textContent = n;
    n > 0 ? el.setAttribute("data-on", "1") : el.removeAttribute("data-on");
  };
  setBadge("#badge-results", items.length);
  setBadge("#badge-queue", unverified.length);
  setBadge("#badge-lists", verified.length);

  const gem = STATE.engine.gemini;
  const dot = $("#ml-dot");
  let dotState, label, sub;
  if (gem.configured && gem.last_failure) {
    dotState = "failed";
    label = "Gemini unavailable";
    sub = `Using rules. ${String(gem.last_failure).slice(0, 70)}`;
  } else if (gem.configured) {
    dotState = "ready";
    label = "Gemini AI";
    sub = gem.model ? `Model: ${gem.model}` : "Ready — classifies on first use";
  } else {
    dotState = "rules";
    label = "Rule-based";
    sub = "Add a Gemini key for AI";
  }
  dot.dataset.s = dotState;
  $("#ml-label").textContent = label;
  $("#ml-sub").textContent = sub;

  $("#project-chip").textContent = STATE.location
    ? `${STATE.project_name} · ${STATE.location}`
    : STATE.project_name;

  if (SCREEN === "dashboard") renderDashboard(items, unverified, verified);
  if (SCREEN === "results") renderResults(items);
  if (SCREEN === "queue") renderQueue(unverified);
  if (SCREEN === "lists") renderLists(verified);
}

function renderDashboard(items, unverified, verified) {
  $("#metrics").innerHTML = [
    ["Documents", STATE.documents, ""],
    ["Extracted items", items.length, "a"],
    ["Unverified", unverified.length, "w"],
    ["Verified", verified.length, "o"],
    ["Linked IFC", STATE.linked_ifc, ""],
  ].map(([lbl, val, cls]) => `<div class="metric ${cls}"><b>${val}</b><span>${lbl}</span></div>`).join("");

  const cats = Object.entries(STATE.categories).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...cats.map(([, n]) => n));
  $("#cat-breakdown").innerHTML = cats.length
    ? cats.map(([c, n]) => `
        <div class="cat-bar">
          <span>${esc(c)}</span>
          <div class="track"><div class="fill" style="width:${(n / max) * 100}%"></div></div>
          <b>${n}</b>
        </div>`).join("")
    : `<p class="muted sm">No data extracted yet. Head to <b>Input &amp; Ingest</b> to get started.</p>`;

  $("#feed").innerHTML = STATE.activity.length
    ? STATE.activity.map((a) => `<li><code>${esc(a.time)}</code><span>${esc(a.message)}</span></li>`).join("")
    : `<li>No activity yet.</li>`;

  const emps = Object.entries(STATE.employees);
  $("#emp-list").innerHTML = emps.length
    ? emps.map(([n, r]) => `<span class="chip">${esc(n)}${r ? `<small>${esc(r)}</small>` : ""}</span>`).join("")
    : `<p class="muted sm">Load project context to populate the directory.</p>`;

  $("#ifc-list").innerHTML = STATE.ifc_objects.length
    ? STATE.ifc_objects.map((o) => `<span class="chip">${esc(o.id)}<small>${esc(o.type)}</small></span>`).join("")
    : `<p class="muted sm">Load context or upload an .ifc file.</p>`;
}

function confBar(c) {
  return `<div class="conf"><span>${Math.round(c * 100)}%</span><div class="bar"><i style="width:${c * 100}%"></i></div></div>`;
}

function metaRow(item) {
  const owner = item.owner
    ? `<span class="on">👤 <b>${esc(item.owner)}</b>${item.owner_role ? ` · ${esc(item.owner_role)}` : ""}</span>`
    : `<span>👤 No owner detected</span>`;
  const ifc = item.ifc_object
    ? `<span class="on">🏗 <b>${esc(item.ifc_object)}</b>${item.ifc_type ? ` · ${esc(item.ifc_type)}` : ""}</span>`
    : `<span>🏗 No BIM link</span>`;
  return `<div class="meta">${owner}${ifc}
    <span>→ <b>${esc(item.target_system)}</b></span>
    <span>src <b>${esc(item.source_doc)}</b></span>
    <span>${esc(METHOD_LABELS[item.method] || "keyword rules")}</span></div>`;
}

function itemCard(item, actions = "") {
  return `<div class="item ${catClass(item.category)}">
    <div class="item-head">
      <span class="tag cat">${esc(item.category)}</span>
      <span class="tag st-${esc(item.status)}">${esc(item.status)}</span>
      ${confBar(item.confidence)}
    </div>
    <p class="quote">"${esc(item.text)}"</p>
    ${item.actionable_detail ? `<div class="detail">🎯 <b>Key detail:</b> ${esc(item.actionable_detail)}</div>` : ""}
    ${metaRow(item)}
    ${actions}
  </div>`;
}

function renderResults(items) {
  const cats = ["All", ...Object.keys(STATE.target_systems)];
  $("#result-filters").innerHTML = cats
    .map((c) => {
      const n = c === "All" ? items.length : items.filter((i) => i.category === c).length;
      return `<button class="${CAT_FILTER === c ? "active" : ""}" data-cat="${esc(c)}">${esc(c)} (${n})</button>`;
    }).join("");

  const shown = CAT_FILTER === "All" ? items : items.filter((i) => i.category === CAT_FILTER);
  $("#results-count").textContent = `${shown.length} of ${items.length} items`;
  $("#results-body").innerHTML = shown.length
    ? shown.map((i) => itemCard(i)).join("")
    : `<div class="card empty"><b>Nothing extracted yet</b>Go to Input &amp; Ingest to run the pipeline.</div>`;
}

function ownerOptions(selected) {
  const names = Object.keys(STATE.employees);
  const opts = ["Unassigned", ...names];
  const cur = selected && names.includes(selected) ? selected : "Unassigned";
  return opts.map((n) => `<option value="${esc(n)}" ${n === cur ? "selected" : ""}>${esc(n)}</option>`).join("");
}

function renderQueue(unverified) {
  $("#queue-count").textContent = `${unverified.length} item${unverified.length === 1 ? "" : "s"} awaiting review`;
  $("#btn-approve-all").disabled = unverified.length === 0;

  $("#queue-body").innerHTML = unverified.length
    ? unverified.map((item) => {
        const cats = Object.keys(STATE.target_systems)
          .map((c) => `<option value="${esc(c)}" ${c === item.category ? "selected" : ""}>${esc(c)}</option>`).join("");
        const actions = `<div class="item-actions">
          <div class="field"><label>Category</label><select data-role="cat" data-id="${item.id}">${cats}</select></div>
          <div class="field"><label>Assign to</label><select data-role="owner" data-id="${item.id}">${ownerOptions(item.owner)}</select></div>
          <div class="spacer"></div>
          <button class="btn primary" data-act="verify" data-id="${item.id}">Verify &amp; assign</button>
          <button class="btn danger" data-act="reject" data-id="${item.id}">Reject</button>
        </div>`;
        return itemCard(item, actions);
      }).join("")
    : `<div class="card empty"><b>Queue is empty</b>Every extracted item has been reviewed.</div>`;
}

function renderLists(verified) {
  $$("#group-mode button").forEach((b) => b.classList.toggle("active", b.dataset.mode === GROUP_MODE));
  $("#lists-count").textContent = `${verified.length} verified item${verified.length === 1 ? "" : "s"}`;

  if (!verified.length) {
    $("#lists-body").innerHTML = `<div class="card empty"><b>No verified items yet</b>Approve items in the Verification Queue first.</div>`;
    return;
  }

  const groups = {};
  for (const item of verified) {
    const key = GROUP_MODE === "category" ? item.category || "Uncategorized" : item.owner || "Unassigned";
    (groups[key] ||= []).push(item);
  }

  $("#lists-body").innerHTML = Object.entries(groups)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, list]) => {
      const cards = list.map((item) => {
        const canNotify = STATE.phone_book.includes(item.owner);
        const audit = `<details class="audit"><summary>Details &amp; audit trail</summary>
          <div class="audit-body">
            <span>Confidence: <b>${Math.round(item.confidence * 100)}%</b> · via ${esc(METHOD_LABELS[item.method] || "keyword rules")}</span>
            ${item.ifc_object ? `<span>Linked IFC: <b>${esc(item.ifc_object)}</b> (${esc(item.ifc_type || "Unknown")})</span>` : ""}
            <span>Source: ${esc(item.source_doc)} (${esc(item.source_type)})</span>
            <span>Extracted: ${esc(item.extraction_time)}</span>
            <span>Verified: ${esc(item.approval_time || "—")} by ${esc(item.approver || "—")}</span>
            ${canNotify
              ? `<div class="row"><button class="btn ok sm" data-act="notify" data-id="${item.id}">📱 Send WhatsApp to ${esc(item.owner)}</button></div>`
              : `<span class="muted">No phone number on file for WhatsApp routing.</span>`}
          </div></details>`;
        return itemCard(item, audit);
      }).join("");

      return `<div class="group">
        <div class="group-head"><h3>${esc(name)}</h3><span class="tag">${list.length} item${list.length === 1 ? "" : "s"}</span></div>
        ${cards}
      </div>`;
    }).join("");
}

const SAMPLES = {
  chat: {
    label: "Messy site chat",
    hint: "Lowercase, first names, no keywords — the hard case.",
    text:
      "Team - quick roundup from site today. The curtain wall for W-18 is pushed again, looking at 2 weeks now because the yard released late.\n" +
      "sarah is on it but she needs the scaffold cleared before anything moves.\n\n" +
      "anna flagged we're about 3.5k over on the facade package - markus needs to sign that off before friday or it rolls into next month.\n\n" +
      "david spotted damp near WIN-11 during the walkround, reckons the seal has gone. wants a re-inspection booked.\n\n" +
      "also can someone confirm who's actually owning the roof detail now? was john but I don't think that's still the case.",
  },
  email: {
    label: "Formal email",
    hint: "A well-structured project email covering all seven categories.",
    text:
      "Subject: Green Tower - weekly coordination update\n\n" +
      "Hi team,\n" +
      "The delivery of fire-rated door leafs for W-15 has slipped by 3 working days because of a late release from the yard.\n" +
      "Sarah Weber must arrange access, tools, and delivery timing with the facade subcontractor for the east elevation.\n" +
      "Anna Keller confirmed the overtime claim will add roughly EUR 1,200 to the package.\n" +
      "David Braun noted a hairline crack near D-201 during the walkthrough and requested a re-inspection.\n" +
      "Markus Fischer approved the revised finish specification for R-301.\n" +
      "John Miller keeps responsibility for the shaft coordination until handover.\n" +
      "Open point: the final sign-off for the service core remains with the client team.\n\n" +
      "Regards,\nMichael Schmidt",
  },
};

// ----------------------------------------------------------------- events --
$("#nav").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-item");
  if (btn) go(btn.dataset.screen);
});

$("#result-filters").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-cat]");
  if (btn) { CAT_FILTER = btn.dataset.cat; render(); }
});

$("#group-mode").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-mode]");
  if (btn) { GROUP_MODE = btn.dataset.mode; render(); }
});

// sample buttons
document.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-sample]");
  if (!btn) return;
  const sample = SAMPLES[btn.dataset.sample];
  if (!sample) return;
  $("#text-input").value = sample.text;
  $("#text-input").scrollIntoView({ behavior: "smooth", block: "center" });
  toast(`${sample.label} loaded`, "Click Analyze text to run the pipeline.");
});

// item actions
document.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const item = STATE.items.find((i) => i.id === btn.dataset.id);
  if (!item) return;
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");

  if (btn.dataset.act === "verify") {
    const cat = document.querySelector(`select[data-role="cat"][data-id="${item.id}"]`)?.value;
    const owner = document.querySelector(`select[data-role="owner"][data-id="${item.id}"]`)?.value;
    if (cat) {
      item.category = cat;
      item.target_system = TARGET_SYSTEMS[cat] || cat;
    }
    item.owner = owner && owner !== "Unassigned" ? owner : null;
    item.owner_role = CONTEXT.employees[item.owner] || "";
    item.status = "VERIFIED";
    item.approval_time = now;
    item.approver = "Human User";
    log(`Verified item → ${item.category} (${item.target_system}).`);
    apply();
    toast("Item verified", `Routed to ${item.category}`, "ok");
  } else if (btn.dataset.act === "reject") {
    item.status = "REJECTED";
    item.approval_time = now;
    item.approver = "Human User";
    log(`Rejected ${item.category} item.`);
    apply();
    toast("Item rejected");
  }
});

$("#btn-approve-all").addEventListener("click", () => {
  const now = new Date().toISOString().slice(0, 19).replace("T", " ");
  let n = 0;
  for (const item of STATE.items) {
    if (item.status === "UNVERIFIED") {
      item.status = "VERIFIED";
      item.approval_time = now;
      item.approver = "Demo User";
      n++;
    }
  }
  log(`Bulk approved ${n} items.`);
  apply();
  toast(`${n} item${n === 1 ? "" : "s"} approved`, "", "ok");
});

// --- API key ---
function refreshKeyUI() {
  const key = apiKey();
  const note = $("#key-note");
  $("#api-key").value = key;
  note.className = key ? "note ok" : "note";
  note.textContent = key
    ? "Key saved in this browser. Extraction will use Gemini."
    : "No key set — extraction falls back to keyword matching.";
  recount();
  render();
}

$("#btn-save-key").addEventListener("click", () => {
  const val = $("#api-key").value.trim();
  if (!val) return toast("Nothing to save", "Paste a key first.", "err");
  try {
    localStorage.setItem(KEY_STORAGE, val);
  } catch {
    return toast("Could not save", "This browser blocks local storage.", "err");
  }
  STATE.engine.gemini.last_failure = null;
  refreshKeyUI();
  toast("Key saved", "Gemini will handle the next extraction.", "ok");
});

$("#btn-clear-key").addEventListener("click", () => {
  try { localStorage.removeItem(KEY_STORAGE); } catch { /* ignore */ }
  STATE.engine.gemini.last_failure = null;
  refreshKeyUI();
  toast("Key cleared", "Back to keyword matching.");
});

// --- extraction ---
async function runExtraction(text, sourceDoc, sourceType, noteSel) {
  const note = $(noteSel);
  note.textContent = `Running ${engineLabel()}…`;
  const result = await extract(text, {
    apiKey: apiKey(),
    employees: Object.keys(CONTEXT.employees),
    ifcObjects: Object.keys(CONTEXT.ifc),
  });

  STATE.engine.gemini.model = result.model;
  STATE.engine.gemini.last_failure = result.error;
  addItems(result.items, sourceDoc, sourceType);
  note.textContent = "";

  if (result.error) toast("Gemini unavailable", `Fell back to keyword rules. ${result.error.slice(0, 90)}`, "err");
  return result;
}

$("#btn-analyze").addEventListener("click", async () => {
  const text = $("#text-input").value.trim();
  if (!text) return toast("Nothing to analyze", "Paste some text first.", "err");

  const btn = $("#btn-analyze");
  btn.disabled = true;
  btn.textContent = "Analyzing…";
  try {
    const r = await runExtraction(text, "USER_INPUT", "MANUAL", "#analyze-note");
    log(`Extracted ${r.items.length} items from user input.`);
    apply();
    if (r.items.length) {
      toast(`${r.items.length} item${r.items.length === 1 ? "" : "s"} extracted`, "Review them in the Verification Queue.", "ok");
      go("queue");
    } else {
      toast("No items extracted", "No statement matched a project category.", "");
    }
  } catch (err) {
    toast("Analysis failed", err.message, "err");
    $("#analyze-note").textContent = "";
  } finally {
    btn.disabled = false;
    btn.textContent = "Analyze text";
  }
});

$("#btn-ingest").addEventListener("click", async () => {
  const btn = $("#btn-ingest");
  const limit = Math.max(1, Math.min(parseInt($("#ingest-limit").value, 10) || 3, CONTEXT.documents.length));
  btn.disabled = true;
  btn.textContent = "Ingesting…";
  let total = 0;
  try {
    for (const doc of CONTEXT.documents.slice(0, limit)) {
      const r = await runExtraction(doc.text, doc.id, doc.type, "#ingest-note");
      total += r.items.length;
    }
    log(`Ingested ${limit} documents — ${total} items extracted.`);
    apply();
    toast(`${total} items extracted`, `From ${limit} document(s).`, "ok");
    if (total) go("queue");
  } catch (err) {
    toast("Ingest failed", err.message, "err");
    $("#ingest-note").textContent = "";
  } finally {
    btn.disabled = false;
    btn.textContent = "Run batch ingest";
  }
});

$("#btn-reset").addEventListener("click", () => {
  if (!confirm("Clear all extracted items and activity?")) return;
  const key = STATE.engine.gemini;
  STATE = blankState();
  STATE.engine.gemini = { ...key, last_failure: null };
  log("Workspace reset.");
  apply();
  go("dashboard");
  toast("Workspace reset");
});

// ------------------------------------------------------------------ boot --
(async function boot() {
  try {
    const res = await fetch("./context.json");
    const ctx = await res.json();
    CONTEXT = {
      employees: ctx.employees || {},
      ifc: ctx.ifc || {},
      documents: ctx.documents || [],
      project_name: ctx.project_name || "Green Tower Office Building",
      location: ctx.location || "",
    };
  } catch {
    toast("Could not load project context", "Entity linking will be limited.", "err");
  }

  STATE = blankState();
  $("#ingest-limit").max = String(Math.max(1, CONTEXT.documents.length));
  refreshKeyUI();
  go("dashboard");
})();
