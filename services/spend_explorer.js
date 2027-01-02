import { state, hasDatabase, query, formatDateInput } from "../db.js";
import {
  ensureMonthlySnapshotsTable,
  compareMonthCodes,
  parseMonthCodeToDate,
  dateToMonthCode,
} from "./budget_snapshots.js";
import {
  ensureCashbookPoLinksTable,
  applyManualPoLinks,
  fetchLinkablePos,
  isPoApproved,
} from "./po_links.js";

const SHORT_MONTHS = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];
const SHORT_CAP_MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const FULL_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function formatMonthShortLabel(monthCode) {
  const m = String(monthCode || "").trim().toLowerCase().match(/^([a-z]{3})_(\d{4})$/);
  if (!m) return String(monthCode || "");
  const idx = SHORT_MONTHS.indexOf(m[1]);
  if (idx === -1) return String(monthCode || "");
  return `${SHORT_CAP_MONTHS[idx]} ${m[2].slice(-2)}`;
}

export function formatMonthFullLabel(monthCode) {
  const m = String(monthCode || "").trim().toLowerCase().match(/^([a-z]{3})_(\d{4})$/);
  if (!m) return String(monthCode || "");
  const idx = SHORT_MONTHS.indexOf(m[1]);
  if (idx === -1) return String(monthCode || "");
  return `${FULL_MONTHS[idx]} ${m[2]}`;
}

export function classifyGlGroup(glCode) {
  const code = String(glCode || "").trim().toUpperCase();
  if (code.startsWith("2")) return "operating_exp";
  if (code.startsWith("RFE")) return "reserve_exp";
  if (code.startsWith("1")) return "operating_inc";
  if (code.startsWith("RFI")) return "reserve_inc";
  return "other";
}

export function normalizePayeeName(transactionText) {
  let s = String(transactionText || "").trim();
  if (!s) return "Unspecified Payee";
  s = s
    .replace(/\b(?:INV|INVOICE|REF|ACC|PO|EFT|PMT|PAYMENT)\s*[:#-]?\s*[A-Z0-9/-]+\b/gi, " ")
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ")
    .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, " ")
    .replace(/#\d+\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s || String(transactionText || "").trim();
}

function resolveSupplierGrouping(row, approvedVendors) {
  const supplierCode = String(row.supplier_code || "").trim().toUpperCase();
  const txText = String(row.transaction_text || "").trim();
  const txUpper = txText.toUpperCase();

  let matchedVendor = null;
  if (supplierCode) {
    matchedVendor = (approvedVendors || []).find(
      (v) => String(v.supplier_code || "").trim().toUpperCase() === supplierCode
    );
  }
  if (!matchedVendor && txText) {
    matchedVendor = (approvedVendors || []).find((v) => {
      const pattern = String(v.match_pattern || "").trim().toUpperCase();
      return pattern.length >= 3 && txUpper.includes(pattern);
    });
  }

  if (supplierCode) {
    return {
      supplier_key: `SUP:${supplierCode}`,
      supplier_name: matchedVendor?.vendor_name || normalizePayeeName(txText),
      supplier_code: supplierCode,
      matchedVendor,
    };
  }

  if (matchedVendor) {
    return {
      supplier_key: `AV:${matchedVendor.id}`,
      supplier_name: matchedVendor.vendor_name,
      supplier_code: String(matchedVendor.supplier_code || "").trim().toUpperCase(),
      matchedVendor,
    };
  }

  const normalized = normalizePayeeName(txText);
  return {
    supplier_key: `PAYEE:${normalized.toUpperCase()}`,
    supplier_name: normalized,
    supplier_code: "",
    matchedVendor: null,
  };
}

function getNextMonthStart(monthCode) {
  const start = parseMonthCodeToDate(monthCode);
  if (!start) return null;
  const dt = new Date(`${start}T00:00:00Z`);
  dt.setUTCMonth(dt.getUTCMonth() + 1);
  return dt.toISOString().slice(0, 10);
}

export async function getAvailableMonths() {
  const found = new Set();

  if (hasDatabase()) {
    await Promise.all([
      ensureMonthlySnapshotsTable(query),
      ensureCashbookPoLinksTable(query),
    ]);

    const [colRows, logRows, snapRows, cbRows] = await Promise.all([
      query(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'master_budget'
      `),
      query(`
        SELECT report_month
        FROM public.weconnectu_report_logs
        WHERE report_month IS NOT NULL
      `).catch(() => []),
      query(`
        SELECT DISTINCT month_code
        FROM public.monthly_budget_snapshots
        WHERE month_code IS NOT NULL
      `).catch(() => []),
      query(`
        SELECT DISTINCT TO_CHAR(transaction_date, 'YYYY-MM-01') AS ym
        FROM public.cashbook_allocations
        WHERE transaction_date IS NOT NULL
      `).catch(() => []),
    ]);

    for (const r of colRows) {
      if (/^[a-z]{3}_\d{4}$/.test(r.column_name)) found.add(r.column_name);
    }
    for (const r of logRows) {
      const code = dateToMonthCode(r.report_month);
      if (code) found.add(code);
    }
    for (const r of snapRows) {
      const code = String(r.month_code || "").trim().toLowerCase();
      if (/^[a-z]{3}_\d{4}$/.test(code)) found.add(code);
    }
    for (const r of cbRows) {
      const code = dateToMonthCode(r.ym);
      if (code) found.add(code);
    }
  } else {
    for (const row of state.master_budget || []) {
      for (const k of Object.keys(row)) {
        if (/^[a-z]{3}_\d{4}$/.test(k)) found.add(k);
      }
    }
    for (const r of state.weconnectu_report_logs || []) {
      if (r.key && /^[a-z]{3}_\d{4}$/.test(r.key)) found.add(r.key);
    }
    for (const k of state.monthly_budget_snapshots.keys()) {
      if (/^[a-z]{3}_\d{4}$/.test(k)) found.add(k);
    }
    for (const c of state.cashbook_audit || []) {
      const code = dateToMonthCode(c.transaction_date);
      if (code) found.add(code);
    }
  }

  if (found.size === 0) {
    found.add("oct_2026");
  }

  return Array.from(found)
    .sort(compareMonthCodes)
    .map((key) => ({
      key,
      shortLabel: formatMonthShortLabel(key),
      fullLabel: formatMonthFullLabel(key),
    }));
}

async function loadRawDataForExplorer(allMonthKeys, upToMonth) {
  const cutoffNextDate = getNextMonthStart(upToMonth);

  if (hasDatabase()) {
    const validColsQuery = await query(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'master_budget'
    `);
    const validColSet = new Set(validColsQuery.map((c) => c.column_name));
    const selectMonthCols = allMonthKeys.filter((k) => validColSet.has(k));
    const monthSelectSql = selectMonthCols.length
      ? `, ${selectMonthCols.map((c) => `COALESCE("${c}", 0)::numeric AS "${c}"`).join(", ")}`
      : "";

    const [budgetRows, snapshotRows, auditRows, linkRows, linkablePos, vendorRows] = await Promise.all([
      query(`
        SELECT gl_code, description,
               COALESCE(ytd, 0)::numeric AS ytd,
               COALESCE(budget_ytd, 0)::numeric AS budget_ytd,
               COALESCE(variance, 0)::numeric AS variance,
               COALESCE(total_budget, 0)::numeric AS total_budget
               ${monthSelectSql}
        FROM public.master_budget
        WHERE gl_code IS NOT NULL AND gl_code NOT LIKE '%/000'
        ORDER BY gl_code ASC
      `),
      query(
        `SELECT gl_code, description,
                COALESCE(month_actual, 0)::numeric AS month_actual,
                COALESCE(ytd, 0)::numeric AS ytd,
                COALESCE(budget_ytd, 0)::numeric AS budget_ytd,
                COALESCE(variance, 0)::numeric AS variance,
                COALESCE(total_budget, 0)::numeric AS total_budget
         FROM public.monthly_budget_snapshots
         WHERE month_code = $1`,
        [upToMonth]
      ).catch(() => []),
      cutoffNextDate
        ? query(
            `SELECT transaction_date, transaction_text, amount, gl_code, supplier_code,
                    authority_tier, min_quotes_required, po_number, quotes_attached, compliance_verdict
             FROM vw_cashbook_compliance_audit
             WHERE transaction_date < $1::date
             ORDER BY transaction_date DESC`,
            [cutoffNextDate]
          )
        : query(
            `SELECT transaction_date, transaction_text, amount, gl_code, supplier_code,
                    authority_tier, min_quotes_required, po_number, quotes_attached, compliance_verdict
             FROM vw_cashbook_compliance_audit
             ORDER BY transaction_date DESC`
          ),
      cutoffNextDate
        ? query(
            `SELECT transaction_date, transaction_text, amount, gl_code, po_number, notes
             FROM public.cashbook_po_links
             WHERE transaction_date < $1::date`,
            [cutoffNextDate]
          ).catch(() => [])
        : query(
            `SELECT transaction_date, transaction_text, amount, gl_code, po_number, notes
             FROM public.cashbook_po_links`
          ).catch(() => []),
      fetchLinkablePos(query).catch(() => []),
      query(
        `SELECT id, vendor_name, match_pattern, supplier_code, gl_code,
                monthly_threshold_amount, expiry_date, is_active
         FROM public.approved_vendors`
      ).catch(() => []),
    ]);

    const posByNumber = new Map(linkablePos.map((po) => [po.po_number.toUpperCase(), po]));
    const enrichedAudit = applyManualPoLinks(auditRows, linkRows, posByNumber).map((row) => ({
      ...row,
      transaction_date: formatDateInput(row.transaction_date),
      month_code: dateToMonthCode(row.transaction_date),
    }));

    return {
      budgetRows,
      snapshotRows,
      cashbookRows: enrichedAudit,
      approvedVendors: vendorRows,
    };
  }

  // In-memory fallback mode
  const budgetRows = (state.master_budget || [])
    .filter((b) => !String(b.gl_code || "").endsWith("/000"))
    .sort((a, b) => String(a.gl_code).localeCompare(String(b.gl_code)));
  const snapshotRows = state.monthly_budget_snapshots.get(upToMonth) || [];
  const linkablePos = (state.po_log || []).map((po) => ({
    ...po,
    po_number: String(po.po_number || "").trim(),
    matrix_category: po.approval_requirement || "",
    dynamic_min_quotes: Number(po.dynamic_min_quotes || 0),
    is_approved: isPoApproved(po),
  }));
  const posByNumber = new Map(linkablePos.map((po) => [po.po_number.toUpperCase(), po]));
  const rawCb = (state.cashbook_audit || []).filter((r) => {
    if (!cutoffNextDate) return true;
    return formatDateInput(r.transaction_date) < cutoffNextDate;
  });
  const enrichedAudit = applyManualPoLinks(rawCb, state.cashbook_po_links || [], posByNumber).map((row) => ({
    ...row,
    transaction_date: formatDateInput(row.transaction_date),
    month_code: dateToMonthCode(row.transaction_date),
  }));

  return {
    budgetRows,
    snapshotRows,
    cashbookRows: enrichedAudit,
    approvedVendors: state.approved_vendors || [],
  };
}

export async function getSpendExplorerData({
  upToMonth = "",
  focusMonth = "",
  direction = "payments",
} = {}) {
  const allMonths = await getAvailableMonths();
  const monthKeys = allMonths.map((m) => m.key);
  const latestMonth = monthKeys[monthKeys.length - 1] || "oct_2026";
  const resolvedUpTo = monthKeys.includes(upToMonth) ? upToMonth : latestMonth;
  const activeMonths = allMonths.filter((m) => compareMonthCodes(m.key, resolvedUpTo) <= 0);
  const activeKeys = activeMonths.map((m) => m.key);
  const resolvedFocus = activeKeys.includes(focusMonth) ? focusMonth : resolvedUpTo;

  const { budgetRows, snapshotRows, cashbookRows, approvedVendors } = await loadRawDataForExplorer(
    activeKeys,
    resolvedUpTo
  );

  const snapshotByGl = new Map(
    (snapshotRows || []).map((s) => [String(s.gl_code || "").trim(), s])
  );

  // Build cashbook stats per GL code (payments only by default for spend analysis, or matching flow)
  const cbByGl = new Map();
  for (const row of cashbookRows) {
    const amt = Number(row.amount || 0);
    if (direction === "payments" && amt >= 0) continue;
    if (direction === "receipts" && amt <= 0) continue;
    const gl = String(row.gl_code || "").trim();
    if (!gl) continue;
    if (!cbByGl.has(gl)) {
      cbByGl.set(gl, { txCount: 0, totalAbs: 0, linkedPoCount: 0, compliantCount: 0 });
    }
    const bucket = cbByGl.get(gl);
    bucket.txCount++;
    bucket.totalAbs += Math.abs(amt);
    if (row.po_number) bucket.linkedPoCount++;
    const verdict = String(row.compliance_verdict || "");
    if (verdict.includes("COMPLIANT") && !verdict.includes("NON-COMPLIANT")) {
      bucket.compliantCount++;
    }
  }

  // 1. Build GL Matrix Rows
  const glRows = budgetRows.map((b) => {
    const glCode = String(b.gl_code || "").trim();
    const snap = snapshotByGl.get(glCode);
    const months = {};
    let syncedSum = 0;
    let nonZeroCount = 0;

    for (const mKey of activeKeys) {
      let val = Number(b[mKey] || 0);
      if (mKey === resolvedUpTo && snap && snap.month_actual != null && val === 0) {
        val = Number(snap.month_actual || 0);
      }
      months[mKey] = Number(val.toFixed(2));
      syncedSum += val;
      if (Math.abs(val) > 0.005) nonZeroCount++;
    }

    const ytdActual = Number((snap ? snap.ytd : b.ytd) || 0);
    const budgetYtd = Number((snap ? snap.budget_ytd : b.budget_ytd) || 0);
    const totalBudget = Number((snap ? snap.total_budget : b.total_budget) || 0);
    const variance = Number((ytdActual - budgetYtd).toFixed(2));
    const focusActual = Number(months[resolvedFocus] || 0);
    const avgMonthly = nonZeroCount > 0 ? syncedSum / nonZeroCount : 0;

    const spikeMonths = activeKeys.filter((mKey) => {
      const val = Math.abs(months[mKey] || 0);
      return avgMonthly > 500 && val > avgMonthly * 1.65 && val > 1000;
    });

    const cbStats = cbByGl.get(glCode) || { txCount: 0, totalAbs: 0, linkedPoCount: 0, compliantCount: 0 };

    return {
      gl_code: glCode,
      description: b.description || snap?.description || "",
      group: classifyGlGroup(glCode),
      months,
      focus_month_actual: Number(focusActual.toFixed(2)),
      synced_months_sum: Number(syncedSum.toFixed(2)),
      to_date_ytd: Number(ytdActual.toFixed(2)),
      budget_ytd: Number(budgetYtd.toFixed(2)),
      variance,
      total_budget: Number(totalBudget.toFixed(2)),
      pct_ytd: budgetYtd > 0 ? Number(((ytdActual / budgetYtd) * 100).toFixed(1)) : 0,
      pct_annual: totalBudget > 0 ? Number(((ytdActual / totalBudget) * 100).toFixed(1)) : 0,
      spike_months: spikeMonths,
      cashbook_tx_count: cbStats.txCount,
      cashbook_linked_po_count: cbStats.linkedPoCount,
    };
  });

  // 2. Build Supplier Matrix Rows from cashbook_allocations
  const supplierMap = new Map();
  for (const row of cashbookRows) {
    const rawAmt = Number(row.amount || 0);
    if (direction === "payments" && rawAmt >= 0) continue;
    if (direction === "receipts" && rawAmt <= 0) continue;

    const spendAmt = direction === "all" ? Math.abs(rawAmt) : Math.abs(rawAmt);
    const { supplier_key, supplier_name, supplier_code, matchedVendor } = resolveSupplierGrouping(
      row,
      approvedVendors
    );

    if (!supplierMap.has(supplier_key)) {
      const emptyMonths = {};
      for (const mKey of activeKeys) emptyMonths[mKey] = 0;
      supplierMap.set(supplier_key, {
        supplier_key,
        supplier_name,
        supplier_code,
        is_approved_vendor: Boolean(matchedVendor && matchedVendor.is_active !== false),
        approved_threshold: matchedVendor ? Number(matchedVendor.monthly_threshold_amount || 0) : 0,
        months: emptyMonths,
        focus_month_spend: 0,
        to_date_spend: 0,
        tx_count: 0,
        gl_codes_set: new Set(),
        po_numbers_set: new Set(),
        linked_po_count: 0,
        compliant_count: 0,
        non_compliant_count: 0,
      });
    }

    const entry = supplierMap.get(supplier_key);
    const mKey = row.month_code;
    if (mKey && Object.prototype.hasOwnProperty.call(entry.months, mKey)) {
      entry.months[mKey] = Number((entry.months[mKey] + spendAmt).toFixed(2));
    }
    if (mKey === resolvedFocus) {
      entry.focus_month_spend = Number((entry.focus_month_spend + spendAmt).toFixed(2));
    }
    entry.to_date_spend = Number((entry.to_date_spend + spendAmt).toFixed(2));
    entry.tx_count++;

    if (row.gl_code) entry.gl_codes_set.add(String(row.gl_code).trim());
    if (row.po_number) {
      entry.linked_po_count++;
      entry.po_numbers_set.add(String(row.po_number).trim());
    }

    const verdict = String(row.compliance_verdict || "");
    if (verdict.includes("COMPLIANT") && !verdict.includes("NON-COMPLIANT")) {
      entry.compliant_count++;
    } else if (verdict.includes("NON-COMPLIANT")) {
      entry.non_compliant_count++;
    }
  }

  const supplierRows = Array.from(supplierMap.values())
    .map((s) => {
      const activeMonthsCount = activeKeys.filter((k) => (s.months[k] || 0) > 0).length;
      const thresholdExceededMonths =
        s.approved_threshold > 0
          ? activeKeys.filter((k) => (s.months[k] || 0) > s.approved_threshold)
          : [];
      const complianceRatePct =
        s.tx_count > 0 ? Math.round((s.compliant_count / s.tx_count) * 100) : 0;

      return {
        supplier_key: s.supplier_key,
        supplier_name: s.supplier_name,
        supplier_code: s.supplier_code,
        is_approved_vendor: s.is_approved_vendor,
        approved_threshold: s.approved_threshold,
        threshold_exceeded_months: thresholdExceededMonths,
        months: s.months,
        focus_month_spend: s.focus_month_spend,
        to_date_spend: s.to_date_spend,
        tx_count: s.tx_count,
        active_months_count: activeMonthsCount,
        gl_codes: Array.from(s.gl_codes_set).sort(),
        po_numbers: Array.from(s.po_numbers_set).sort(),
        linked_po_count: s.linked_po_count,
        compliant_count: s.compliant_count,
        non_compliant_count: s.non_compliant_count,
        compliance_rate_pct: complianceRatePct,
      };
    })
    .sort((a, b) => b.to_date_spend - a.to_date_spend);

  return {
    allMonths,
    activeMonths,
    upToMonth: resolvedUpTo,
    focusMonth: resolvedFocus,
    direction,
    hasPeriodSnapshot: snapshotRows.length > 0,
    glRows,
    supplierRows,
  };
}

export async function getDrilldownTransactions({
  mode = "gl",
  key = "",
  upToMonth = "",
  month = "all",
  direction = "payments",
} = {}) {
  const allMonths = await getAvailableMonths();
  const monthKeys = allMonths.map((m) => m.key);
  const latestMonth = monthKeys[monthKeys.length - 1] || "oct_2026";
  const resolvedUpTo = monthKeys.includes(upToMonth) ? upToMonth : latestMonth;
  const activeKeys = monthKeys.filter((k) => compareMonthCodes(k, resolvedUpTo) <= 0);
  const targetMonth = month !== "all" && activeKeys.includes(month) ? month : "all";

  const { cashbookRows, approvedVendors } = await loadRawDataForExplorer(activeKeys, resolvedUpTo);

  const matched = [];
  for (const row of cashbookRows) {
    const rawAmt = Number(row.amount || 0);
    if (direction === "payments" && rawAmt >= 0) continue;
    if (direction === "receipts" && rawAmt <= 0) continue;
    if (targetMonth !== "all" && row.month_code !== targetMonth) continue;

    if (mode === "gl") {
      if (String(row.gl_code || "").trim() !== String(key || "").trim()) continue;
      const resolved = resolveSupplierGrouping(row, approvedVendors);
      matched.push({
        transaction_date: row.transaction_date,
        month_code: row.month_code,
        month_label: formatMonthShortLabel(row.month_code),
        transaction_text: row.transaction_text,
        amount: rawAmt,
        abs_amount: Math.abs(rawAmt),
        gl_code: row.gl_code || "",
        supplier_code: row.supplier_code || "",
        supplier_name: resolved.supplier_name,
        po_number: row.po_number || "",
        compliance_verdict: row.compliance_verdict || "UNKNOWN",
        is_manual_po_link: Boolean(row.is_manual_po_link),
      });
    } else {
      const resolved = resolveSupplierGrouping(row, approvedVendors);
      if (resolved.supplier_key !== key) continue;
      matched.push({
        transaction_date: row.transaction_date,
        month_code: row.month_code,
        month_label: formatMonthShortLabel(row.month_code),
        transaction_text: row.transaction_text,
        amount: rawAmt,
        abs_amount: Math.abs(rawAmt),
        gl_code: row.gl_code || "",
        supplier_code: row.supplier_code || "",
        supplier_name: resolved.supplier_name,
        po_number: row.po_number || "",
        compliance_verdict: row.compliance_verdict || "UNKNOWN",
        is_manual_po_link: Boolean(row.is_manual_po_link),
      });
    }
  }

  // Group breakdown inside drill-down (Suppliers for GL mode, GLs for Supplier mode)
  const breakdownMap = new Map();
  for (const tx of matched) {
    const bKey = mode === "gl" ? tx.supplier_name : (tx.gl_code || "Uncoded GL");
    if (!breakdownMap.has(bKey)) {
      breakdownMap.set(bKey, { label: bKey, total: 0, count: 0 });
    }
    const b = breakdownMap.get(bKey);
    b.total = Number((b.total + tx.abs_amount).toFixed(2));
    b.count++;
  }

  const breakdown = Array.from(breakdownMap.values()).sort((a, b) => b.total - a.total);
  const totalAmount = matched.reduce((acc, tx) => acc + tx.abs_amount, 0);

  return {
    mode,
    key,
    upToMonth: resolvedUpTo,
    month: targetMonth,
    totalAmount: Number(totalAmount.toFixed(2)),
    count: matched.length,
    breakdown,
    transactions: matched,
  };
}
