function formatZAR(value) {
  const num = Number(value || 0);
  return num.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function readLinkablePos() {
  const el = document.getElementById("linkable-pos-data");
  if (!el) return [];
  try {
    const parsed = JSON.parse(el.textContent || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let allPos = readLinkablePos();
let activeTx = null;

function computePreviewVerdict(po) {
  if (!po) return null;
  if (!po.is_approved) {
    return {
      verdict: "NON-COMPLIANT: PO Not Approved",
      ok: false,
      detail: `Current PO status is "${po.calculated_approval_status || po.submission_status || "Pending"}". Approve it in Purchase Order Controls for this spend to show as Compliant.`,
    };
  }
  const minQuotes = Number(po.dynamic_min_quotes || 0);
  const quotes = Number(po.quotes_provided || 0);
  if (minQuotes > 0 && quotes < minQuotes) {
    return {
      verdict: "NON-COMPLIANT: Insufficient Quotes",
      ok: false,
      detail: `PO is approved, but only ${quotes} of ${minQuotes} required quotes are attached.`,
    };
  }
  return {
    verdict: "COMPLIANT",
    ok: true,
    detail: `PO is approved with ${quotes}${minQuotes > 0 ? "/" + minQuotes : ""} quote(s). Linking will mark this expenditure as COMPLIANT.`,
  };
}

function renderPoPreview() {
  const selectEl = document.getElementById("po-link-select");
  const previewEl = document.getElementById("po-link-preview");
  const saveBtn = document.getElementById("po-link-save");
  if (!selectEl || !previewEl) return;

  const selectedNum = selectEl.value;
  const po = allPos.find((p) => p.po_number === selectedNum) || null;
  if (!po) {
    previewEl.style.display = "none";
    if (saveBtn) saveBtn.disabled = true;
    return;
  }

  if (saveBtn) saveBtn.disabled = false;
  const check = computePreviewVerdict(po);

  previewEl.replaceChildren();
  previewEl.style.display = "block";
  previewEl.style.borderColor = check.ok ? "#bbf7d0" : "#fecaca";
  previewEl.style.background = check.ok ? "#f0fdf4" : "#fef2f2";

  const topRow = document.createElement("div");
  topRow.style.cssText = "display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px; flex-wrap:wrap;";

  const badge = document.createElement("span");
  badge.className = `badge-compliance ${check.ok ? "badge-compliant" : "badge-non-compliant"}`;
  badge.textContent = check.ok ? `✓ ${check.verdict}` : `🛑 ${check.verdict}`;

  const poMetaLink = document.createElement("a");
  poMetaLink.href = `/po_form?po_number=${encodeURIComponent(po.po_number)}`;
  poMetaLink.target = "_blank";
  poMetaLink.rel = "noopener noreferrer";
  poMetaLink.style.cssText = "color: var(--accent-blue); font-weight: 600; text-decoration: none;";
  poMetaLink.textContent = "Open PO Details ↗";

  topRow.appendChild(badge);
  topRow.appendChild(poMetaLink);

  const metaLine = document.createElement("div");
  metaLine.style.cssText = "color: #334155; margin-bottom: 4px;";
  metaLine.textContent = `Vendor: ${po.recommended_vendor || "-"} • GL: ${po.gl_code || "-"} • Est. Cost: R ${formatZAR(po.estimated_cost)} • Quotes: ${po.quotes_provided}/${po.dynamic_min_quotes || 0}`;

  const detailLine = document.createElement("div");
  detailLine.style.cssText = check.ok ? "color: #15803d; font-weight: 500;" : "color: #b91c1c; font-weight: 500;";
  detailLine.textContent = check.detail;

  previewEl.appendChild(topRow);
  previewEl.appendChild(metaLine);
  previewEl.appendChild(detailLine);
}

function populatePoSelect(filterText = "", preferredPo = "") {
  const selectEl = document.getElementById("po-link-select");
  if (!selectEl) return;

  const q = filterText.trim().toLowerCase();
  const txGl = String(activeTx?.glCode || "").trim().toLowerCase();

  const sorted = [...allPos]
    .filter((po) => {
      if (!q) return true;
      const haystack = `${po.po_number} ${po.description} ${po.recommended_vendor} ${po.gl_code} ${po.submission_status}`.toLowerCase();
      return haystack.includes(q);
    })
    .sort((a, b) => {
      const aGl = txGl && String(a.gl_code || "").toLowerCase() === txGl ? 1 : 0;
      const bGl = txGl && String(b.gl_code || "").toLowerCase() === txGl ? 1 : 0;
      if (aGl !== bGl) return bGl - aGl;
      if (a.is_approved !== b.is_approved) return a.is_approved ? -1 : 1;
      return String(b.po_date || "").localeCompare(String(a.po_date || ""));
    });

  selectEl.replaceChildren();

  if (sorted.length === 0) {
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "";
    emptyOpt.textContent = allPos.length === 0
      ? "No Purchase Orders exist yet — create one under Purchase Orders"
      : "No matching Purchase Orders found";
    selectEl.appendChild(emptyOpt);
    renderPoPreview();
    return;
  }

  for (const po of sorted) {
    const opt = document.createElement("option");
    opt.value = po.po_number;
    const statusLabel = po.is_approved
      ? "Approved"
      : (po.calculated_approval_status || po.submission_status || "Pending");
    const glMatchTag = txGl && String(po.gl_code || "").toLowerCase() === txGl ? "★ Same GL • " : "";
    const desc = po.description ? po.description.slice(0, 45) : "No description";
    opt.textContent = `${po.po_number} — ${desc} (R ${formatZAR(po.estimated_cost)}) [${glMatchTag}${statusLabel}]`;
    selectEl.appendChild(opt);
  }

  if (preferredPo && sorted.some((p) => p.po_number.toUpperCase() === preferredPo.toUpperCase())) {
    const matched = sorted.find((p) => p.po_number.toUpperCase() === preferredPo.toUpperCase());
    if (matched) selectEl.value = matched.po_number;
  }

  renderPoPreview();
}

function setModalError(msg) {
  const errEl = document.getElementById("po-link-error");
  if (!errEl) return;
  if (!msg) {
    errEl.style.display = "none";
    errEl.textContent = "";
  } else {
    errEl.style.display = "block";
    errEl.textContent = msg;
  }
}

function closePoModal() {
  const modal = document.getElementById("po-link-modal");
  if (modal) modal.classList.remove("open");
  activeTx = null;
  setModalError("");
}

async function openPoModal(btn) {
  const modal = document.getElementById("po-link-modal");
  if (!modal) return;

  activeTx = {
    transaction_date: btn.dataset.txDate || "",
    transaction_text: btn.dataset.txText || "",
    amount: Number(btn.dataset.txAmount || 0),
    glCode: btn.dataset.txGl || "",
    currentPo: btn.dataset.currentPo || "",
    notes: btn.dataset.poNotes || "",
  };

  document.getElementById("po-modal-tx-text").textContent = activeTx.transaction_text;
  document.getElementById("po-modal-tx-amount").textContent = `R ${formatZAR(activeTx.amount)}`;
  document.getElementById("po-modal-tx-date").textContent = activeTx.transaction_date;
  document.getElementById("po-modal-tx-gl").textContent = activeTx.glCode || "No GL";

  const searchInput = document.getElementById("po-link-search");
  const notesInput = document.getElementById("po-link-notes");
  if (searchInput) searchInput.value = "";
  if (notesInput) notesInput.value = activeTx.notes || "";
  setModalError("");

  modal.classList.add("open");

  // Refresh PO list in case new POs were created in another tab
  try {
    const resp = await fetch("/api/expenditure/pos", {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    if (resp.ok) {
      const data = await resp.json();
      if (Array.isArray(data.pos)) allPos = data.pos;
    }
  } catch {
    // Keep server-rendered list on transient fetch failure
  }

  populatePoSelect("", activeTx.currentPo);
}

async function savePoLink() {
  if (!activeTx) return;
  const selectEl = document.getElementById("po-link-select");
  const notesInput = document.getElementById("po-link-notes");
  const saveBtn = document.getElementById("po-link-save");
  const poNumber = selectEl?.value?.trim() || "";

  if (!poNumber) {
    setModalError("Please select a Purchase Order to link.");
    return;
  }

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "Linking...";
  }
  setModalError("");

  try {
    const resp = await fetch("/api/expenditure/link-po", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        transaction_date: activeTx.transaction_date,
        transaction_text: activeTx.transaction_text,
        amount: activeTx.amount,
        gl_code: activeTx.glCode || null,
        po_number: poNumber,
        notes: notesInput?.value?.trim() || "",
      }),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || "Could not link Purchase Order.");
    }

    window.location.reload();
  } catch (err) {
    setModalError(err.message || "Failed to link Purchase Order.");
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Link PO & Update Compliance";
    }
  }
}

async function handleUnlinkClick(btn) {
  if (!btn.classList.contains("confirming")) {
    btn.classList.add("confirming");
    btn.textContent = "Confirm Unlink?";
    setTimeout(() => {
      if (btn.isConnected && btn.classList.contains("confirming")) {
        btn.classList.remove("confirming");
        btn.textContent = "Unlink";
      }
    }, 3500);
    return;
  }

  btn.disabled = true;
  btn.textContent = "Removing...";

  try {
    const resp = await fetch("/api/expenditure/unlink-po", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: JSON.stringify({
        transaction_date: btn.dataset.txDate || "",
        transaction_text: btn.dataset.txText || "",
        amount: Number(btn.dataset.txAmount || 0),
      }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || "Could not unlink Purchase Order.");
    }
    window.location.reload();
  } catch (err) {
    btn.classList.remove("confirming");
    btn.disabled = false;
    btn.textContent = "Unlink";
    console.error("[Unlink PO Error]", err);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".po-link-trigger").forEach((btn) => {
    btn.addEventListener("click", () => openPoModal(btn));
  });

  document.querySelectorAll(".po-unlink-trigger").forEach((btn) => {
    btn.addEventListener("click", () => handleUnlinkClick(btn));
  });

  document.getElementById("po-link-search")?.addEventListener("input", (e) => {
    populatePoSelect(e.target.value || "", document.getElementById("po-link-select")?.value || "");
  });

  document.getElementById("po-link-select")?.addEventListener("change", renderPoPreview);
  document.getElementById("po-link-save")?.addEventListener("click", savePoLink);
  document.getElementById("po-link-cancel")?.addEventListener("click", closePoModal);
  document.getElementById("po-link-close-x")?.addEventListener("click", closePoModal);

  document.getElementById("po-link-modal")?.addEventListener("click", (e) => {
    if (e.target?.id === "po-link-modal") closePoModal();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePoModal();
  });
});
