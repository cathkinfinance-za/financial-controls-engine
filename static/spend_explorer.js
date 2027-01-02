function readBootstrap() {
  const el = document.getElementById("spend-explorer-bootstrap");
  if (!el) return null;
  try {
    return JSON.parse(el.textContent || "{}");
  } catch {
    return null;
  }
}

const data = readBootstrap() || {
  initialTab: "gl",
  accountGroup: "operating_exp",
  direction: "payments",
  upToMonth: "",
  focusMonth: "",
  activeMonths: [],
  glRows: [],
  supplierRows: [],
};

const state = {
  tab: data.initialTab || "gl",
  search: "",
  group: data.accountGroup || "operating_exp",
  supplierFilter: "all",
  focusMonth: data.focusMonth || "",
  upToMonth: data.upToMonth || "",
  direction: data.direction || "payments",
  sortCol: "to_date",
  sortDir: "desc",
  expandedKey: null,
  drillMonth: "all",
  drillCache: new Map(),
};

function formatZAR(val) {
  const num = Number(val || 0);
  return num.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function getFilteredGlRows() {
  const q = state.search.trim().toLowerCase();
  const rows = (data.glRows || []).filter((r) => {
    if (state.group !== "all" && r.group !== state.group) return false;
    if (q) {
      const hay = `${r.gl_code} ${r.description}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const dir = state.sortDir === "asc" ? 1 : -1;
  return rows.sort((a, b) => {
    if (state.sortCol === "name") {
      return dir * String(a.gl_code).localeCompare(String(b.gl_code));
    }
    if (state.sortCol === "focus") {
      return dir * (Number(a.months[state.focusMonth] || 0) - Number(b.months[state.focusMonth] || 0));
    }
    if (state.sortCol === "budget_ytd") {
      return dir * (Number(a.budget_ytd || 0) - Number(b.budget_ytd || 0));
    }
    if (state.sortCol === "variance") {
      return dir * (Number(a.variance || 0) - Number(b.variance || 0));
    }
    return dir * (Number(a.to_date_ytd || 0) - Number(b.to_date_ytd || 0));
  });
}

function getFilteredSupplierRows() {
  const q = state.search.trim().toLowerCase();
  const rows = (data.supplierRows || []).filter((r) => {
    if (state.supplierFilter === "non_compliant" && r.non_compliant_count === 0) return false;
    if (state.supplierFilter === "approved" && !r.is_approved_vendor) return false;
    if (state.supplierFilter === "threshold_exceeded" && (!r.threshold_exceeded_months || r.threshold_exceeded_months.length === 0)) return false;
    if (q) {
      const hay = `${r.supplier_name} ${r.supplier_code} ${(r.gl_codes || []).join(" ")} ${(r.po_numbers || []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const dir = state.sortDir === "asc" ? 1 : -1;
  return rows.sort((a, b) => {
    if (state.sortCol === "name") {
      return dir * String(a.supplier_name).localeCompare(String(b.supplier_name));
    }
    if (state.sortCol === "focus") {
      return dir * (Number(a.months[state.focusMonth] || 0) - Number(b.months[state.focusMonth] || 0));
    }
    if (state.sortCol === "tx_count") {
      return dir * (Number(a.tx_count || 0) - Number(b.tx_count || 0));
    }
    if (state.sortCol === "compliance") {
      return dir * (Number(a.compliance_rate_pct || 0) - Number(b.compliance_rate_pct || 0));
    }
    return dir * (Number(a.to_date_spend || 0) - Number(b.to_date_spend || 0));
  });
}

function createSortHeader(label, colKey, alignLeft = false, extraClass = "") {
  const th = document.createElement("th");
  th.className = `${alignLeft ? "col-left" : ""} ${extraClass}`.trim();
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "sort-btn";
  const arrow = state.sortCol === colKey ? (state.sortDir === "asc" ? " ↑" : " ↓") : "";
  btn.textContent = `${label}${arrow}`;
  btn.addEventListener("click", () => {
    if (state.sortCol === colKey) {
      state.sortDir = state.sortDir === "desc" ? "asc" : "desc";
    } else {
      state.sortCol = colKey;
      state.sortDir = colKey === "name" ? "asc" : "desc";
    }
    render();
  });
  th.appendChild(btn);
  return th;
}

function updateKpis(rows) {
  const focusObj = (data.activeMonths || []).find((m) => m.key === state.focusMonth);
  const focusName = focusObj ? focusObj.fullLabel : state.focusMonth;

  if (state.tab === "gl") {
    const focusTotal = rows.reduce((acc, r) => acc + Number(r.months[state.focusMonth] || 0), 0);
    const ytdTotal = rows.reduce((acc, r) => acc + Number(r.to_date_ytd || 0), 0);
    const budgetYtdTotal = rows.reduce((acc, r) => acc + Number(r.budget_ytd || 0), 0);
    const varianceTotal = ytdTotal - budgetYtdTotal;
    const txTotal = rows.reduce((acc, r) => acc + Number(r.cashbook_tx_count || 0), 0);
    const pct = budgetYtdTotal > 0 ? ((ytdTotal / budgetYtdTotal) * 100).toFixed(1) : "0.0";

    document.getElementById("kpi-label-1").textContent = `${focusName} Total`;
    document.getElementById("kpi-val-1").textContent = `R ${formatZAR(focusTotal)}`;
    document.getElementById("kpi-note-1").textContent = `${rows.length} GL accounts · ${txTotal} cashbook entries`;

    document.getElementById("kpi-label-2").textContent = "To-Date Actual (YTD)";
    document.getElementById("kpi-val-2").textContent = `R ${formatZAR(ytdTotal)}`;
    document.getElementById("kpi-note-2").textContent = `${pct}% of YTD budget`;

    document.getElementById("kpi-label-3").textContent = "To-Date Budget (YTD)";
    document.getElementById("kpi-val-3").textContent = `R ${formatZAR(budgetYtdTotal)}`;
    document.getElementById("kpi-note-3").textContent = `As of ${(data.activeMonths || []).slice(-1)[0]?.fullLabel || state.upToMonth}`;

    document.getElementById("kpi-label-4").textContent = "Net YTD Variance";
    const vEl = document.getElementById("kpi-val-4");
    vEl.textContent = `${varianceTotal >= 0 ? "+R " : "-R "}${formatZAR(Math.abs(varianceTotal))}`;
    vEl.className = `kpi-figure ${varianceTotal > 0 ? "state-danger" : "state-ok"}`;
    document.getElementById("kpi-note-4").textContent = varianceTotal > 0 ? "Above YTD budget" : "Within YTD budget";
  } else {
    const focusTotal = rows.reduce((acc, r) => acc + Number(r.months[state.focusMonth] || 0), 0);
    const toDateTotal = rows.reduce((acc, r) => acc + Number(r.to_date_spend || 0), 0);
    const txTotal = rows.reduce((acc, r) => acc + Number(r.tx_count || 0), 0);
    const compliantTotal = rows.reduce((acc, r) => acc + Number(r.compliant_count || 0), 0);
    const linkedTotal = rows.reduce((acc, r) => acc + Number(r.linked_po_count || 0), 0);
    const approvedVendorsCount = rows.filter((r) => r.is_approved_vendor).length;
    const compPct = txTotal > 0 ? Math.round((compliantTotal / txTotal) * 100) : 0;

    document.getElementById("kpi-label-1").textContent = `${focusName} Spend`;
    document.getElementById("kpi-val-1").textContent = `R ${formatZAR(focusTotal)}`;
    document.getElementById("kpi-note-1").textContent = `${rows.filter((r) => (r.months[state.focusMonth] || 0) > 0).length} active suppliers in month`;

    document.getElementById("kpi-label-2").textContent = "To-Date Cashbook Total";
    document.getElementById("kpi-val-2").textContent = `R ${formatZAR(toDateTotal)}`;
    document.getElementById("kpi-note-2").textContent = `${rows.length} suppliers · ${txTotal} transactions`;

    document.getElementById("kpi-label-3").textContent = "Approved Vendors";
    document.getElementById("kpi-val-3").textContent = `${approvedVendorsCount} / ${rows.length}`;
    document.getElementById("kpi-note-3").textContent = `${linkedTotal} transactions linked to a PO`;

    document.getElementById("kpi-label-4").textContent = "Compliance Coverage";
    const cEl = document.getElementById("kpi-val-4");
    cEl.textContent = `${compPct}%`;
    cEl.className = `kpi-figure ${compPct >= 80 ? "state-ok" : compPct >= 50 ? "state-warn" : "state-danger"}`;
    document.getElementById("kpi-note-4").textContent = `${compliantTotal} compliant of ${txTotal} entries`;
  }
}

async function loadDrilldown(mode, key, panelEl, colSpan) {
  const cacheKey = `${mode}|${key}|${state.upToMonth}|${state.drillMonth}|${state.direction}`;
  if (state.drillCache.has(cacheKey)) {
    renderDrilldownPanel(panelEl, mode, key, state.drillCache.get(cacheKey));
    return;
  }

  panelEl.replaceChildren();
  const loading = document.createElement("div");
  loading.style.padding = "12px 0";
  for (let i = 0; i < 3; i++) {
    const sk = document.createElement("div");
    sk.className = "skeleton-line";
    sk.style.width = `${85 - i * 15}%`;
    loading.appendChild(sk);
  }
  panelEl.appendChild(loading);

  try {
    const url = `/api/spend-explorer/transactions?mode=${encodeURIComponent(mode)}&key=${encodeURIComponent(key)}&upTo=${encodeURIComponent(state.upToMonth)}&month=${encodeURIComponent(state.drillMonth)}&direction=${encodeURIComponent(state.direction)}`;
    const resp = await fetch(url, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
    });
    const payload = await resp.json();
    if (!resp.ok) throw new Error(payload.error || "Could not load transactions.");
    state.drillCache.set(cacheKey, payload);
    if (state.expandedKey === key) {
      renderDrilldownPanel(panelEl, mode, key, payload);
    }
  } catch (err) {
    panelEl.replaceChildren();
    const errDiv = document.createElement("div");
    errDiv.className = "state-danger";
    errDiv.textContent = err.message || "Failed to load transaction breakdown.";
    panelEl.appendChild(errDiv);
  }
}

function renderDrilldownPanel(panelEl, mode, key, payload) {
  panelEl.replaceChildren();

  const top = document.createElement("div");
  top.className = "drilldown-top";

  const heading = document.createElement("div");
  heading.className = "drilldown-heading";
  heading.textContent = `${mode === "gl" ? "Cashbook Breakdown for GL " : "Payment Ledger for "}${key} · ${payload.count} transaction(s) · R ${formatZAR(payload.totalAmount)}`;

  const monthFilters = document.createElement("div");
  monthFilters.className = "drilldown-month-filters";

  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = `month-filter-btn ${state.drillMonth === "all" ? "active" : ""}`;
  allBtn.textContent = "All To-Date";
  allBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    state.drillMonth = "all";
    loadDrilldown(mode, key, panelEl);
  });
  monthFilters.appendChild(allBtn);

  for (const m of data.activeMonths || []) {
    const mBtn = document.createElement("button");
    mBtn.type = "button";
    mBtn.className = `month-filter-btn ${state.drillMonth === m.key ? "active" : ""}`;
    mBtn.textContent = m.shortLabel;
    mBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      state.drillMonth = m.key;
      loadDrilldown(mode, key, panelEl);
    });
    monthFilters.appendChild(mBtn);
  }

  top.appendChild(heading);
  top.appendChild(monthFilters);
  panelEl.appendChild(top);

  if (payload.breakdown && payload.breakdown.length > 0) {
    const strip = document.createElement("div");
    strip.className = "breakdown-strip";
    const lead = document.createElement("span");
    lead.style.fontWeight = "600";
    lead.style.color = "#475569";
    lead.textContent = mode === "gl" ? "Top Suppliers:" : "GL Accounts Paid:";
    strip.appendChild(lead);

    for (const item of payload.breakdown.slice(0, 8)) {
      const bItem = document.createElement("div");
      bItem.className = "breakdown-item";
      const lbl = document.createElement("span");
      lbl.style.fontWeight = "600";
      lbl.textContent = item.label;
      const val = document.createElement("span");
      val.style.color = "#64748b";
      val.style.fontVariantNumeric = "tabular-nums";
      val.textContent = `R ${formatZAR(item.total)} (${item.count})`;
      bItem.appendChild(lbl);
      bItem.appendChild(val);
      strip.appendChild(bItem);
    }
    panelEl.appendChild(strip);
  }

  if (!payload.transactions || payload.transactions.length === 0) {
    const empty = document.createElement("div");
    empty.style.color = "#64748b";
    empty.style.padding = "12px 0";
    empty.textContent = "No cashbook transactions recorded for this selection. Upload the corresponding monthly Community Report on Financial Analysis to populate detailed cashbook lines.";
    panelEl.appendChild(empty);
    return;
  }

  const subTable = document.createElement("table");
  subTable.className = "subledger-table";

  const thead = document.createElement("thead");
  const headTr = document.createElement("tr");
  const cols = [
    "Date",
    "Transaction Narrative",
    mode === "gl" ? "Supplier" : "GL Code",
    "PO Reference",
    "Compliance Status",
    "Amount",
  ];
  cols.forEach((c, idx) => {
    const th = document.createElement("th");
    if (idx === cols.length - 1) th.style.textAlign = "right";
    th.textContent = c;
    headTr.appendChild(th);
  });
  thead.appendChild(headTr);
  subTable.appendChild(thead);

  const tbody = document.createElement("tbody");
  for (const tx of payload.transactions) {
    const tr = document.createElement("tr");

    const tdDate = document.createElement("td");
    tdDate.style.fontVariantNumeric = "tabular-nums";
    tdDate.textContent = tx.transaction_date;

    const tdDesc = document.createElement("td");
    tdDesc.textContent = tx.transaction_text;

    const tdPeer = document.createElement("td");
    tdPeer.textContent = mode === "gl"
      ? `${tx.supplier_name}${tx.supplier_code ? ` (${tx.supplier_code})` : ""}`
      : (tx.gl_code || "Uncoded");

    const tdPo = document.createElement("td");
    if (tx.po_number) {
      const poLink = document.createElement("a");
      poLink.href = `/po_form?po_number=${encodeURIComponent(tx.po_number)}`;
      poLink.style.color = "#2563eb";
      poLink.style.fontWeight = "600";
      poLink.style.textDecoration = "none";
      poLink.textContent = tx.po_number;
      tdPo.appendChild(poLink);
    } else {
      const linkAction = document.createElement("a");
      linkAction.href = `/expenditure_expose?month=${encodeURIComponent(tx.month_code || state.upToMonth)}#audit-register`;
      linkAction.style.color = "#64748b";
      linkAction.style.textDecoration = "underline";
      linkAction.textContent = "Unlinked · Link in Audit";
      tdPo.appendChild(linkAction);
    }

    const tdVerdict = document.createElement("td");
    const verdict = String(tx.compliance_verdict || "");
    if (verdict.includes("COMPLIANT") && !verdict.includes("NON-COMPLIANT")) {
      tdVerdict.className = "state-ok";
    } else if (verdict.includes("FLAGGED")) {
      tdVerdict.className = "state-warn";
    } else {
      tdVerdict.className = "state-danger";
    }
    tdVerdict.textContent = verdict;

    const tdAmt = document.createElement("td");
    tdAmt.className = "num-cell";
    tdAmt.textContent = `R ${formatZAR(tx.abs_amount)}`;

    tr.append(tdDate, tdDesc, tdPeer, tdPo, tdVerdict, tdAmt);
    tbody.appendChild(tr);
  }

  subTable.appendChild(tbody);
  panelEl.appendChild(subTable);
}

function renderGlTable(rows) {
  const thead = document.getElementById("explorer-thead");
  const tbody = document.getElementById("explorer-tbody");
  const tfoot = document.getElementById("explorer-tfoot");
  const emptyEl = document.getElementById("explorer-empty");
  const months = data.activeMonths || [];

  document.getElementById("ledger-heading").textContent = "Monthly Spend & Variance by GL Code";
  document.getElementById("ledger-count").textContent = `${rows.length} GL account(s)`;

  thead.replaceChildren();
  tbody.replaceChildren();
  tfoot.replaceChildren();

  const headerTr = document.createElement("tr");
  headerTr.appendChild(createSortHeader("GL Account", "name", true, "sticky-col"));
  for (const m of months) {
    const th = document.createElement("th");
    if (m.key === state.focusMonth) th.className = "focus-col-header";
    th.textContent = m.shortLabel;
    headerTr.appendChild(th);
  }
  headerTr.appendChild(createSortHeader("To-Date (YTD)", "to_date"));
  headerTr.appendChild(createSortHeader("Budget YTD", "budget_ytd"));
  headerTr.appendChild(createSortHeader("Variance", "variance"));
  const thAnnual = document.createElement("th");
  thAnnual.textContent = "Annual Budget";
  headerTr.appendChild(thAnnual);
  thead.appendChild(headerTr);

  if (rows.length === 0) {
    emptyEl.style.display = "block";
    return;
  }
  emptyEl.style.display = "none";

  const colCount = months.length + 5;
  const monthTotals = {};
  for (const m of months) monthTotals[m.key] = 0;
  let totalYtd = 0;
  let totalBudgetYtd = 0;
  let totalAnnual = 0;

  for (const r of rows) {
    totalYtd += Number(r.to_date_ytd || 0);
    totalBudgetYtd += Number(r.budget_ytd || 0);
    totalAnnual += Number(r.total_budget || 0);

    const isExpanded = state.expandedKey === r.gl_code;
    const tr = document.createElement("tr");
    tr.className = `data-row ${isExpanded ? "expanded" : ""}`;

    const tdName = document.createElement("td");
    tdName.className = "sticky-col";
    const titleDiv = document.createElement("div");
    titleDiv.className = "row-title";
    const codeSpan = document.createElement("span");
    codeSpan.textContent = `${r.gl_code} · ${r.description || "No description"}`;
    const toggleInd = document.createElement("span");
    toggleInd.style.cssText = "font-size:11px; color:#2563eb; flex-shrink:0;";
    toggleInd.textContent = isExpanded ? "Hide" : "Inspect";
    titleDiv.append(codeSpan, toggleInd);

    const subDiv = document.createElement("div");
    subDiv.className = "row-submeta";
    subDiv.textContent = `${r.cashbook_tx_count} cashbook tx · ${r.cashbook_linked_po_count} PO linked · ${r.pct_ytd}% YTD used`;
    tdName.append(titleDiv, subDiv);
    tr.appendChild(tdName);

    const spikeSet = new Set(r.spike_months || []);
    for (const m of months) {
      const val = Number(r.months[m.key] || 0);
      monthTotals[m.key] += val;
      const td = document.createElement("td");
      td.className = "num-cell";
      if (m.key === state.focusMonth) td.classList.add("focus-col-cell");
      if (spikeSet.has(m.key)) td.classList.add("num-spike");
      else if (val === 0) td.classList.add("num-muted");
      td.textContent = val === 0 ? "-" : formatZAR(val);
      tr.appendChild(td);
    }

    const tdYtd = document.createElement("td");
    tdYtd.className = "num-cell num-strong";
    tdYtd.textContent = formatZAR(r.to_date_ytd);

    const tdBYtd = document.createElement("td");
    tdBYtd.className = "num-cell";
    tdBYtd.textContent = formatZAR(r.budget_ytd);

    const tdVar = document.createElement("td");
    const isOver = (r.group === "operating_inc" || r.group === "reserve_inc")
      ? r.variance < 0
      : r.variance > 0;
    tdVar.className = `num-cell ${isOver ? "state-danger" : "state-ok"}`;
    tdVar.textContent = `${r.variance >= 0 ? "+" : "-"}${formatZAR(Math.abs(r.variance))}`;

    const tdAnn = document.createElement("td");
    tdAnn.className = "num-cell";
    tdAnn.textContent = formatZAR(r.total_budget);

    tr.append(tdYtd, tdBYtd, tdVar, tdAnn);
    tr.addEventListener("click", () => {
      if (state.expandedKey === r.gl_code) {
        state.expandedKey = null;
      } else {
        state.expandedKey = r.gl_code;
        state.drillMonth = "all";
      }
      render();
    });
    tbody.appendChild(tr);

    if (isExpanded) {
      const dTr = document.createElement("tr");
      dTr.className = "drilldown-row";
      const dTd = document.createElement("td");
      dTd.colSpan = colCount;
      const panel = document.createElement("div");
      panel.className = "drilldown-panel";
      dTd.appendChild(panel);
      dTr.appendChild(dTd);
      tbody.appendChild(dTr);
      loadDrilldown("gl", r.gl_code, panel);
    }
  }

  const footTr = document.createElement("tr");
  footTr.className = "totals-row";
  const tdTotalLbl = document.createElement("td");
  tdTotalLbl.className = "sticky-col";
  tdTotalLbl.textContent = `Filtered Totals (${rows.length} accounts)`;
  footTr.appendChild(tdTotalLbl);

  for (const m of months) {
    const td = document.createElement("td");
    td.className = "num-cell";
    if (m.key === state.focusMonth) td.classList.add("focus-col-cell");
    td.textContent = formatZAR(monthTotals[m.key]);
    footTr.appendChild(td);
  }

  const netVar = totalYtd - totalBudgetYtd;
  const fYtd = document.createElement("td");
  fYtd.className = "num-cell";
  fYtd.textContent = formatZAR(totalYtd);

  const fBYtd = document.createElement("td");
  fBYtd.className = "num-cell";
  fBYtd.textContent = formatZAR(totalBudgetYtd);

  const fVar = document.createElement("td");
  fVar.className = `num-cell ${netVar > 0 ? "state-danger" : "state-ok"}`;
  fVar.textContent = `${netVar >= 0 ? "+" : "-"}${formatZAR(Math.abs(netVar))}`;

  const fAnn = document.createElement("td");
  fAnn.className = "num-cell";
  fAnn.textContent = formatZAR(totalAnnual);

  footTr.append(fYtd, fBYtd, fVar, fAnn);
  tfoot.appendChild(footTr);
}

function renderSupplierTable(rows) {
  const thead = document.getElementById("explorer-thead");
  const tbody = document.getElementById("explorer-tbody");
  const tfoot = document.getElementById("explorer-tfoot");
  const emptyEl = document.getElementById("explorer-empty");
  const months = data.activeMonths || [];

  document.getElementById("ledger-heading").textContent = "Monthly & To-Date Spend by Supplier";
  document.getElementById("ledger-count").textContent = `${rows.length} supplier(s)`;

  thead.replaceChildren();
  tbody.replaceChildren();
  tfoot.replaceChildren();

  const headerTr = document.createElement("tr");
  headerTr.appendChild(createSortHeader("Supplier / Vendor", "name", true, "sticky-col"));
  for (const m of months) {
    const th = document.createElement("th");
    if (m.key === state.focusMonth) th.className = "focus-col-header";
    th.textContent = m.shortLabel;
    headerTr.appendChild(th);
  }
  headerTr.appendChild(createSortHeader("To-Date Spend", "to_date"));
  headerTr.appendChild(createSortHeader("Payments", "tx_count"));
  headerTr.appendChild(createSortHeader("Compliance", "compliance"));
  thead.appendChild(headerTr);

  if (rows.length === 0) {
    emptyEl.style.display = "block";
    return;
  }
  emptyEl.style.display = "none";

  const colCount = months.length + 4;
  const monthTotals = {};
  for (const m of months) monthTotals[m.key] = 0;
  let grandTotal = 0;
  let grandTx = 0;
  let grandCompliant = 0;

  for (const r of rows) {
    grandTotal += Number(r.to_date_spend || 0);
    grandTx += Number(r.tx_count || 0);
    grandCompliant += Number(r.compliant_count || 0);

    const isExpanded = state.expandedKey === r.supplier_key;
    const tr = document.createElement("tr");
    tr.className = `data-row ${isExpanded ? "expanded" : ""}`;

    const tdName = document.createElement("td");
    tdName.className = "sticky-col";
    const titleDiv = document.createElement("div");
    titleDiv.className = "row-title";
    const nameSpan = document.createElement("span");
    nameSpan.textContent = `${r.supplier_name}${r.supplier_code ? ` (${r.supplier_code})` : ""}`;
    const toggleInd = document.createElement("span");
    toggleInd.style.cssText = "font-size:11px; color:#2563eb; flex-shrink:0;";
    toggleInd.textContent = isExpanded ? "Hide" : "Inspect";
    titleDiv.append(nameSpan, toggleInd);

    const subDiv = document.createElement("div");
    subDiv.className = "row-submeta";
    const statusText = r.is_approved_vendor
      ? `Approved Vendor${r.approved_threshold > 0 ? ` (Cap R ${formatZAR(r.approved_threshold)}/mo)` : ""}`
      : "Standard / Unlisted Payee";
    const glSummary = (r.gl_codes || []).slice(0, 3).join(", ") || "No GL";
    subDiv.textContent = `${statusText} · GL: ${glSummary}`;
    tdName.append(titleDiv, subDiv);
    tr.appendChild(tdName);

    const overCapMonths = new Set(r.threshold_exceeded_months || []);
    for (const m of months) {
      const val = Number(r.months[m.key] || 0);
      monthTotals[m.key] += val;
      const td = document.createElement("td");
      td.className = "num-cell";
      if (m.key === state.focusMonth) td.classList.add("focus-col-cell");
      if (overCapMonths.has(m.key)) td.classList.add("num-spike");
      else if (val === 0) td.classList.add("num-muted");
      td.textContent = val === 0 ? "-" : formatZAR(val);
      tr.appendChild(td);
    }

    const tdTot = document.createElement("td");
    tdTot.className = "num-cell num-strong";
    tdTot.textContent = formatZAR(r.to_date_spend);

    const tdTx = document.createElement("td");
    tdTx.className = "num-cell";
    tdTx.textContent = `${r.tx_count} (${r.linked_po_count} PO)`;

    const tdComp = document.createElement("td");
    tdComp.className = `num-cell ${
      r.compliance_rate_pct === 100
        ? "state-ok"
        : r.compliance_rate_pct >= 50
        ? "state-warn"
        : "state-danger"
    }`;
    tdComp.textContent = `${r.compliance_rate_pct}%`;

    tr.append(tdTot, tdTx, tdComp);
    tr.addEventListener("click", () => {
      if (state.expandedKey === r.supplier_key) {
        state.expandedKey = null;
      } else {
        state.expandedKey = r.supplier_key;
        state.drillMonth = "all";
      }
      render();
    });
    tbody.appendChild(tr);

    if (isExpanded) {
      const dTr = document.createElement("tr");
      dTr.className = "drilldown-row";
      const dTd = document.createElement("td");
      dTd.colSpan = colCount;
      const panel = document.createElement("div");
      panel.className = "drilldown-panel";
      dTd.appendChild(panel);
      dTr.appendChild(dTd);
      tbody.appendChild(dTr);
      loadDrilldown("supplier", r.supplier_key, panel);
    }
  }

  const footTr = document.createElement("tr");
  footTr.className = "totals-row";
  const tdTotalLbl = document.createElement("td");
  tdTotalLbl.className = "sticky-col";
  tdTotalLbl.textContent = `Filtered Totals (${rows.length} suppliers)`;
  footTr.appendChild(tdTotalLbl);

  for (const m of months) {
    const td = document.createElement("td");
    td.className = "num-cell";
    if (m.key === state.focusMonth) td.classList.add("focus-col-cell");
    td.textContent = formatZAR(monthTotals[m.key]);
    footTr.appendChild(td);
  }

  const fTot = document.createElement("td");
  fTot.className = "num-cell";
  fTot.textContent = formatZAR(grandTotal);

  const fTx = document.createElement("td");
  fTx.className = "num-cell";
  fTx.textContent = String(grandTx);

  const fComp = document.createElement("td");
  const totalRate = grandTx > 0 ? Math.round((grandCompliant / grandTx) * 100) : 0;
  fComp.className = `num-cell ${totalRate >= 80 ? "state-ok" : totalRate >= 50 ? "state-warn" : "state-danger"}`;
  fComp.textContent = `${totalRate}%`;

  footTr.append(fTot, fTx, fComp);
  tfoot.appendChild(footTr);
}

function render() {
  const glWrapper = document.getElementById("gl-group-wrapper");
  const supWrapper = document.getElementById("supplier-filter-wrapper");
  if (glWrapper) glWrapper.style.display = state.tab === "gl" ? "flex" : "none";
  if (supWrapper) supWrapper.style.display = state.tab === "supplier" ? "flex" : "none";

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    const isActive = btn.dataset.tab === state.tab;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", isActive ? "true" : "false");
  });

  if (state.tab === "gl") {
    const rows = getFilteredGlRows();
    updateKpis(rows);
    renderGlTable(rows);
  } else {
    const rows = getFilteredSupplierRows();
    updateKpis(rows);
    renderSupplierTable(rows);
  }
}

function reloadServerParams() {
  const params = new URLSearchParams();
  params.set("tab", state.tab);
  params.set("upTo", state.upToMonth);
  params.set("focus", state.focusMonth);
  params.set("direction", state.direction);
  params.set("group", state.group);
  window.location.href = `/spend_explorer?${params.toString()}`;
}

document.addEventListener("DOMContentLoaded", () => {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = btn.dataset.tab || "gl";
      state.expandedKey = null;
      state.sortCol = "to_date";
      state.sortDir = "desc";
      render();
    });
  });

  document.getElementById("explorer-search")?.addEventListener("input", (e) => {
    state.search = e.target.value || "";
    render();
  });

  document.getElementById("explorer-group")?.addEventListener("change", (e) => {
    state.group = e.target.value || "all";
    state.expandedKey = null;
    render();
  });

  document.getElementById("explorer-supplier-filter")?.addEventListener("change", (e) => {
    state.supplierFilter = e.target.value || "all";
    state.expandedKey = null;
    render();
  });

  document.getElementById("explorer-focus")?.addEventListener("change", (e) => {
    state.focusMonth = e.target.value || state.upToMonth;
    render();
  });

  document.getElementById("explorer-upto")?.addEventListener("change", (e) => {
    state.upToMonth = e.target.value || state.upToMonth;
    state.focusMonth = state.upToMonth;
    reloadServerParams();
  });

  document.getElementById("explorer-direction")?.addEventListener("change", (e) => {
    state.direction = e.target.value || "payments";
    reloadServerParams();
  });

  document.getElementById("export-csv-btn")?.addEventListener("click", () => {
    const params = new URLSearchParams();
    params.set("mode", state.tab);
    params.set("upTo", state.upToMonth);
    params.set("focus", state.focusMonth);
    params.set("direction", state.direction);
    params.set("group", state.group);
    if (state.search.trim()) params.set("q", state.search.trim());
    window.location.href = `/api/spend-explorer/export.csv?${params.toString()}`;
  });

  render();
});
