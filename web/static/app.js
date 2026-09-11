// SSOT web client — talks to the FastAPI backend and renders the 5 screens.
const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

let STATE = null;
let SCREEN = "dashboard";
let CAT_FILTER = "All";
let GROUP_MODE = "category";

const SCREEN_META = {
  dashboard: ["Project Dashboard", "High-level overview of communication flowing into project systems."],
  input: ["Input & Ingest", "Feed the pipeline: paste text, upload documents, or batch-ingest the dataset."],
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
  const m = STATE?.engine?.method;
  if (m === "gemini") return "Gemini AI";
  if (m === "ml") return "local ML models";
  return "keyword rules";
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

async function api(path, opts = {}) {
  const res = await fetch(path, opts);
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error(data?.detail || `Request failed (${res.status})`);
  return data;
}

function apply(state) {
  if (state) STATE = state;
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

  // sidebar badges
  const setBadge = (sel, n) => {
    const el = $(sel);
    el.textContent = n;
    n > 0 ? el.setAttribute("data-on", "1") : el.removeAttribute("data-on");
  };
  setBadge("#badge-results", items.length);
  setBadge("#badge-queue", unverified.length);
  setBadge("#badge-lists", verified.length);

  // Engine status — Gemini > local ML > keyword rules
  const eng = STATE.engine || { method: "rules", gemini: {}, ml_state: "unavailable" };
  const gem = eng.gemini || {};
  const dot = $("#ml-dot");
  const mlState = eng.ml_state;

  let dotState, label, sub;
  if (eng.method === "gemini" && gem.last_failure) {
    // Configured but failing — say so plainly instead of claiming AI is active.
    dotState = "failed";
    label = "Gemini unavailable";
    sub = `Using rules. ${gem.last_failure.slice(0, 70)}`;
  } else if (eng.method === "gemini") {
    dotState = "ready";
    label = "Gemini AI";
    sub = gem.model ? `Model: ${gem.model}` : "Ready — classifies on first use";
  } else if (eng.method === "ml") {
    dotState = "ready";
    label = "Local ML active";
    sub = "Zero-shot + QA extraction";
  } else if (mlState === "loading") {
    dotState = "loading";
    label = "Loading models…";
    sub = "Downloading from Hugging Face";
  } else if (mlState === "failed") {
    dotState = "failed";
    label = "ML failed";
    sub = STATE.ml?.error || "See terminal for details";
  } else {
    dotState = "rules";
    label = "Rule-based";
    sub = "Add GEMINI_API_KEY for AI";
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

// delegated item actions
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn) return;
  const id = btn.dataset.id;
  btn.disabled = true;

  try {
    if (btn.dataset.act === "verify") {
      const cat = document.querySelector(`select[data-role="cat"][data-id="${id}"]`)?.value;
      const owner = document.querySelector(`select[data-role="owner"][data-id="${id}"]`)?.value;
      apply(await api(`/api/items/${id}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ category: cat, owner }),
      }));
      toast("Item verified", `Routed to ${cat}`, "ok");
    } else if (btn.dataset.act === "reject") {
      apply(await api(`/api/items/${id}/reject`, { method: "POST" }));
      toast("Item rejected");
    } else if (btn.dataset.act === "notify") {
      const r = await api(`/api/items/${id}/notify`, { method: "POST" });
      r.simulated
        ? toast("WhatsApp simulated", `Twilio is not configured, so nothing was sent.\nWould go to ${r.to}`, "")
        : toast("WhatsApp sent", `SID ${r.sid}`, "ok");
      btn.disabled = false;
    }
  } catch (err) {
    toast("Action failed", err.message, "err");
    btn.disabled = false;
  }
});

// analyze text
$("#btn-analyze").addEventListener("click", async () => {
  const text = $("#text-input").value.trim();
  if (!text) return toast("Nothing to analyze", "Paste some text first.", "err");

  const btn = $("#btn-analyze");
  btn.disabled = true;
  btn.textContent = "Analyzing…";
  $("#analyze-note").textContent = `Running ${engineLabel()}…`;

  try {
    const r = await api("/api/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    apply(r.state);
    $("#analyze-note").textContent = "";
    if (r.created) {
      toast(`${r.created} item${r.created === 1 ? "" : "s"} extracted`, "Review them in the Verification Queue.", "ok");
      go("queue");
    } else {
      toast("No items extracted", "No sentence matched a project category. Try adding detail like a delay, cost, or defect.", "");
    }
  } catch (err) {
    toast("Analysis failed", err.message, "err");
    $("#analyze-note").textContent = "";
  } finally {
    btn.disabled = false;
    btn.textContent = "Analyze text";
  }
});

// Two ready-made inputs so anyone can try the pipeline without writing their
// own. The chat sample is deliberately messy — lowercase, first names only,
// shorthand figures — because that is where AI extraction clearly beats the
// keyword rules.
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

document.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-sample]");
  if (!btn) return;
  const sample = SAMPLES[btn.dataset.sample];
  if (!sample) return;
  $("#text-input").value = sample.text;
  $("#text-input").scrollIntoView({ behavior: "smooth", block: "center" });
  toast(`${sample.label} loaded`, "Click Analyze text to run the pipeline.");
});

// file upload helpers
function wireDrop(dropSel, inputSel, handler) {
  const drop = $(dropSel), input = $(inputSel);
  drop.addEventListener("click", () => input.click());
  input.addEventListener("change", () => input.files[0] && handler(input.files[0]));
  ["dragover", "dragenter"].forEach((ev) =>
    drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add("over"); }));
  ["dragleave", "drop"].forEach((ev) =>
    drop.addEventListener(ev, () => drop.classList.remove("over")));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    if (e.dataTransfer.files[0]) handler(e.dataTransfer.files[0]);
  });
}

async function upload(path, file, noteSel, onDone) {
  const note = $(noteSel);
  note.className = "note";
  note.textContent = `Processing ${file.name}…`;
  const fd = new FormData();
  fd.append("file", file);
  try {
    const r = await api(path, { method: "POST", body: fd });
    note.className = "note ok";
    onDone(r, note);
  } catch (err) {
    note.className = "note err";
    note.textContent = err.message;
    toast("Upload failed", err.message, "err");
  }
}

wireDrop("#drop-doc", "#file-doc", (file) =>
  upload("/api/analyze/file", file, "#doc-note", (r, note) => {
    apply(r.state);
    note.textContent = `${file.name} → ${r.created} item(s) extracted.`;
    toast(`${r.created} item(s) extracted`, `From ${file.name}`, "ok");
    if (r.created) go("queue");
  }));

wireDrop("#drop-ifc", "#file-ifc", (file) =>
  upload("/api/context/ifc", file, "#ifc-note", (r, note) => {
    apply(r);
    note.textContent = `Parsed ${r.ifc_objects.length} BIM elements from ${file.name}.`;
    toast("IFC parsed", `${r.ifc_objects.length} elements available for linking.`, "ok");
  }));

// context + ingest
$("#btn-demo").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try {
    apply(await api("/api/context/demo", { method: "POST" }));
    toast("Context loaded", `${Object.keys(STATE.employees).length} employees, ${STATE.ifc_objects.length} IFC objects.`, "ok");
  } catch (err) {
    toast("Could not load context", err.message, "err");
  } finally {
    e.target.disabled = false;
  }
});

$("#btn-ingest").addEventListener("click", async () => {
  const btn = $("#btn-ingest");
  const limit = parseInt($("#ingest-limit").value, 10) || 8;
  btn.disabled = true;
  btn.textContent = "Ingesting…";
  $("#ingest-note").textContent = `Running ${engineLabel()} over ${limit} document(s)…`;
  try {
    const r = await api("/api/ingest/dataset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit }),
    });
    apply(r.state);
    $("#ingest-note").textContent = "";
    toast(`${r.created} items extracted`, `From ${r.documents} documents.`, "ok");
    go("queue");
  } catch (err) {
    toast("Ingest failed", err.message, "err");
    $("#ingest-note").textContent = "";
  } finally {
    btn.disabled = false;
    btn.textContent = "Run batch ingest";
  }
});

// reset
$("#btn-reset").addEventListener("click", async () => {
  if (!confirm("Clear all extracted items, project context, and activity?")) return;
  apply(await api("/api/reset", { method: "POST" }));
  toast("Workspace reset");
  go("dashboard");
});

// ------------------------------------------------------------------ boot --
(async function boot() {
  try {
    apply(await api("/api/state"));
  } catch (err) {
    toast("Cannot reach backend", err.message, "err");
  }
})();
