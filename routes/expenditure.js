import fs from "fs";
import path from "path";
import { Router } from "express";
import { GoogleGenAI } from "@google/genai";
import { state, formatZAR, hasDatabase, query, formatDateInput } from "../db.js";
import { ensureDecToNovReconciled } from "../services/reconcile_period.js";
import {
  ensureMonthlySnapshotsTable,
  compareMonthCodes,
  isGenericReportUrl,
} from "../services/budget_snapshots.js";
import {
  ensureCashbookPoLinksTable,
  applyManualPoLinks,
  fetchLinkablePos,
  evaluateLinkedPoCompliance,
  txLinkKey,
  normalizeTxAmount,
  isPoApproved,
} from "../services/po_links.js";

function getFirebaseClientConfig() {
  try {
    const cfgPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (!fs.existsSync(cfgPath)) return null;
    return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    return null;
  }
}

const router = Router();

const VERDICT_ORDER = {
  "NON-COMPLIANT: Missing Approved PO": 1,
  "NON-COMPLIANT: PO Not Approved": 2,
  "NON-COMPLIANT: Insufficient Quotes": 3,
  "FLAGGED: Unbudgeted / Suspense Allocation": 4,
  "FLAGGED: Anti-Splitting Suspected": 5,
  "FLAGGED: Approved Vendor Threshold Exceeded": 6,
  "FLAGGED: Approved Vendor Authorization Expired": 7,
  "COMPLIANT: Approved Regular Vendor": 8,
  "COMPLIANT: Petty/Minor Spend (No PO Required)": 9,
  COMPLIANT: 10,
  "COMPLIANT: Exempt (Payroll Spend)": 11,
};

const MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const SHORT_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const FULL_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

async function getAllowedMonths() {
  const monthEntries = new Map();
  if (hasDatabase()) {
    try {
      const rows = await query(
        `SELECT report_month
         FROM public.weconnectu_report_logs
         WHERE report_month IS NOT NULL
         ORDER BY report_month DESC`
      );
      for (const r of rows) {
        const dt = new Date(r.report_month);
        if (!Number.isNaN(dt.getTime())) {
          const m = dt.getUTCMonth();
          const y = dt.getUTCFullYear();
          const key = `${SHORT_MONTHS[m]}_${y}`;
          const label = `${FULL_MONTHS[m]} ${y}`;
          monthEntries.set(key, label);
        }
      }
      try {
        const snapMonths = await query(
          `SELECT DISTINCT month_code
           FROM public.monthly_budget_snapshots
           WHERE month_code IS NOT NULL`
        );
        for (const r of snapMonths) {
          const key = String(r.month_code || "").trim().toLowerCase();
          if (/^[a-z]{3}_\d{4}$/.test(key) && !monthEntries.has(key)) {
            const [mStr, yStr] = key.split("_");
            const idx = SHORT_MONTHS.indexOf(mStr);
            if (idx !== -1) {
              monthEntries.set(key, `${FULL_MONTHS[idx]} ${yStr}`);
            }
          }
        }
      } catch {
        // Ignore if table doesn't exist yet before ensureMonthlySnapshotsTable
      }
    } catch (err) {
      console.error("Error fetching allowed months:", err);
    }
  } else {
    for (const r of state.weconnectu_report_logs) {
      if (r.key) monthEntries.set(r.key, r.label);
    }
    for (const key of state.monthly_budget_snapshots.keys()) {
      if (/^[a-z]{3}_\d{4}$/.test(key) && !monthEntries.has(key)) {
        const [mStr, yStr] = key.split("_");
        const idx = SHORT_MONTHS.indexOf(mStr);
        if (idx !== -1) {
          monthEntries.set(key, `${FULL_MONTHS[idx]} ${yStr}`);
        }
      }
    }
  }

  if (monthEntries.size === 0) {
    return {
      oct_2026: "October 2026",
      sep_2026: "September 2026",
      aug_2026: "August 2026",
    };
  }

  const sortedKeys = Array.from(monthEntries.keys()).sort((a, b) => compareMonthCodes(b, a));
  const months = {};
  for (const key of sortedKeys) {
    months[key] = monthEntries.get(key);
  }
  return months;
}

router.get("/expenditure_expose", async (req, res) => {
  const reconcileResult = await ensureDecToNovReconciled();
  if (hasDatabase()) {
    try {
      await Promise.all([
        ensureMonthlySnapshotsTable(query),
        ensureCashbookPoLinksTable(query),
      ]);
    } catch (snapErr) {
      console.error("[Expenditure Init Error]", snapErr);
    }
  }

  const allowed_months = await getAllowedMonths();
  const keys = Object.keys(allowed_months);
  const defaultMonth = keys[0] || "oct_2026";
  const selected_month = allowed_months[req.query.month] ? req.query.month : defaultMonth;
  const monthLabel = allowed_months[selected_month];
  const is_latest_month = selected_month === defaultMonth;

  const messages = req.session.flash ? [...req.session.flash] : [];
  req.session.flash = [];
  if (reconcileResult?.status === "error" && reconcileResult.error) {
    messages.push({ category: "danger", text: `Period sync check failed: ${reconcileResult.error}` });
  }

  let all_items = [];
  let has_period_snapshot = false;
  let cachedAnalysis = null;
  let rawAudit = [];
  let linkable_pos = [];
  let report_url = "https://app.weconnectu.co.za";
  let report_url_label = monthLabel;

  if (hasDatabase()) {
    try {
      const cacheRows = await query(
        "SELECT analysis_text FROM public.expenditure_ai_cache WHERE month_code = $1",
        [selected_month]
      );
      if (cacheRows[0]) cachedAnalysis = cacheRows[0].analysis_text;

      // Prefer exact historical period snapshot if this month's report has been ingested
      const snapshotRows = await query(
        `SELECT gl_code, description,
                COALESCE(month_actual, 0) AS selected_month_actual,
                COALESCE(ytd, 0) AS ytd,
                COALESCE(budget_ytd, 0) AS budget_ytd,
                COALESCE(variance, 0) AS variance,
                COALESCE(total_budget, 0) AS total_budget
         FROM public.monthly_budget_snapshots
         WHERE month_code = $1
           AND gl_code NOT LIKE '%/000'
         ORDER BY gl_code ASC`,
        [selected_month]
      );

      if (snapshotRows.length > 0) {
        has_period_snapshot = true;
        all_items = snapshotRows;
      } else {
        // Fallback to live master_budget when no per-month snapshot exists yet
        const safeMonthCol = /^[a-z]{3}_\d{4}$/.test(selected_month) ? selected_month : "ytd";
        try {
          all_items = await query(
            `SELECT gl_code, description, COALESCE(${safeMonthCol}, 0) AS selected_month_actual,
                    COALESCE(ytd, 0) AS ytd, COALESCE(budget_ytd, 0) AS budget_ytd,
                    COALESCE(variance, 0) AS variance, COALESCE(total_budget, 0) AS total_budget
             FROM public.master_budget
             WHERE gl_code NOT LIKE '%/000'
             ORDER BY gl_code ASC`
          );
        } catch {
          all_items = await query(
            `SELECT gl_code, description, 0 AS selected_month_actual,
                    COALESCE(ytd, 0) AS ytd, COALESCE(budget_ytd, 0) AS budget_ytd,
                    COALESCE(variance, 0) AS variance, COALESCE(total_budget, 0) AS total_budget
             FROM public.master_budget
             WHERE gl_code NOT LIKE '%/000'
             ORDER BY gl_code ASC`
          );
        }
      }

      const [mStr, yStr] = selected_month.split("_");
      const targetMonth = MONTH_MAP[mStr];
      const targetYear = Number(yStr);

      rawAudit = await query(
        `SELECT transaction_date, transaction_text, amount, gl_code, supplier_code,
                authority_tier, min_quotes_required, po_number, quotes_attached, compliance_verdict
         FROM vw_cashbook_compliance_audit
         WHERE EXTRACT(MONTH FROM transaction_date) = $1
           AND EXTRACT(YEAR FROM transaction_date) = $2
         ORDER BY transaction_date DESC`,
        [targetMonth, targetYear]
      );

      linkable_pos = await fetchLinkablePos(query);
      const posByNumber = new Map(
        linkable_pos.map((po) => [po.po_number.toUpperCase(), po])
      );
      const monthLinks = await query(
        `SELECT transaction_date, transaction_text, amount, gl_code, po_number, notes
         FROM public.cashbook_po_links
         WHERE EXTRACT(MONTH FROM transaction_date) = $1
           AND EXTRACT(YEAR FROM transaction_date) = $2`,
        [targetMonth, targetYear]
      );
      rawAudit = applyManualPoLinks(rawAudit, monthLinks, posByNumber);

      const selectedMonthDate = `${targetYear}-${String(targetMonth).padStart(2, "0")}-01`;
      const selectedUrlRows = await query(
        `SELECT report_url
         FROM public.weconnectu_report_logs
         WHERE report_month = $1
           AND report_url IS NOT NULL
           AND TRIM(report_url) <> ''
           AND report_url NOT ILIKE '%airtable.com%'
         LIMIT 1`,
        [selectedMonthDate]
      );
      const selectedUrl = selectedUrlRows[0]?.report_url
        ? String(selectedUrlRows[0].report_url).trim()
        : "";

      if (selectedUrl && !isGenericReportUrl(selectedUrl)) {
        report_url = selectedUrl;
        report_url_label = monthLabel;
      } else {
        const latestUrlRows = await query(
          `SELECT report_month, report_url
           FROM public.weconnectu_report_logs
           WHERE report_url IS NOT NULL
             AND TRIM(report_url) <> ''
             AND report_url NOT ILIKE '%airtable.com%'
           ORDER BY (CASE WHEN report_url ~* '^https?://app\\.weconnectu\\.co\\.za/?(#.*)?$' THEN 1 ELSE 0 END) ASC,
                    report_month DESC
           LIMIT 1`
        );
        if (latestUrlRows[0]?.report_url && !isGenericReportUrl(latestUrlRows[0].report_url)) {
          report_url = latestUrlRows[0].report_url;
          const ldt = new Date(latestUrlRows[0].report_month);
          if (!Number.isNaN(ldt.getTime())) {
            report_url_label = `${FULL_MONTHS[ldt.getUTCMonth()]} ${ldt.getUTCFullYear()}`;
          }
        } else {
          report_url = "https://app.weconnectu.co.za";
          report_url_label = monthLabel;
        }
      }
    } catch (err) {
      messages.push({ category: "danger", text: `Database error: ${err.message}` });
    }
  } else {
    const memSnap = state.monthly_budget_snapshots.get(selected_month);
    if (Array.isArray(memSnap) && memSnap.length > 0) {
      has_period_snapshot = true;
      all_items = memSnap
        .filter((item) => !String(item.gl_code).endsWith("/000"))
        .sort((a, b) => a.gl_code.localeCompare(b.gl_code));
    } else {
      all_items = state.master_budget
        .filter((item) => !String(item.gl_code).endsWith("/000"))
        .sort((a, b) => a.gl_code.localeCompare(b.gl_code))
        .map((item) => ({ ...item, selected_month_actual: Number(item[selected_month] || 0) }));
    }
    cachedAnalysis = state.expenditure_ai_cache.get(selected_month) || null;
    const selectedLog = state.weconnectu_report_logs.find((r) => r.key === selected_month);
    if (selectedLog?.report_url && !isGenericReportUrl(selectedLog.report_url)) {
      report_url = selectedLog.report_url;
      report_url_label = selectedLog.label || monthLabel;
    } else {
      const latestLog =
        state.weconnectu_report_logs.find((r) => r.report_url && !isGenericReportUrl(r.report_url)) ||
        state.weconnectu_report_logs[0];
      if (latestLog?.report_url) {
        report_url = isGenericReportUrl(latestLog.report_url)
          ? "https://app.weconnectu.co.za"
          : latestLog.report_url;
        report_url_label = isGenericReportUrl(latestLog.report_url)
          ? monthLabel
          : latestLog.label || monthLabel;
      }
    }

    const [mStr, yStr] = selected_month.split("_");
    const targetMonth = MONTH_MAP[mStr];
    const targetYear = Number(yStr);

    linkable_pos = (state.po_log || []).map((po) => ({
      po_number: String(po.po_number || "").trim(),
      description: po.description || "",
      gl_code: po.gl_code || "",
      estimated_cost: Number(po.estimated_cost || 0),
      recommended_vendor: po.recommended_vendor || "",
      submission_status: po.submission_status || "",
      calculated_approval_status: po.calculated_approval_status || "",
      system_status: po.system_status || "",
      quotes_provided: Number(po.quotes_provided || 0),
      dynamic_min_quotes: Number(po.dynamic_min_quotes || 0),
      matrix_category: po.approval_requirement || "",
      po_date: formatDateInput(po.po_date),
      is_approved: isPoApproved(po),
    }));
    const posByNumber = new Map(
      linkable_pos.map((po) => [po.po_number.toUpperCase(), po])
    );

    const memAuditRows = (state.cashbook_audit || []).filter((row) => {
      const dt = new Date(row.transaction_date);
      return (
        !Number.isNaN(dt.getTime()) &&
        dt.getUTCMonth() + 1 === targetMonth &&
        dt.getUTCFullYear() === targetYear
      );
    });
    rawAudit = applyManualPoLinks(memAuditRows, state.cashbook_po_links, posByNumber);
  }

  const groupedRaw = {};
  const category_totals = {};
  for (const row of rawAudit) {
    const v = row.compliance_verdict || "UNKNOWN";
    if (!groupedRaw[v]) groupedRaw[v] = [];
    groupedRaw[v].push({ ...row, transaction_date: formatDateInput(row.transaction_date) });
    category_totals[v] = (category_totals[v] || 0) + Math.abs(Number(row.amount || 0));
  }

  const sortedCats = Object.keys(groupedRaw).sort(
    (a, b) => (VERDICT_ORDER[a] ?? 99) - (VERDICT_ORDER[b] ?? 99)
  );
  const grouped_audit = {};
  for (const cat of sortedCats) grouped_audit[cat] = groupedRaw[cat];

  const income_items = all_items.filter(
    (i) => String(i.gl_code).startsWith("1") || String(i.gl_code).startsWith("RFI")
  );
  const expenditure_items = all_items.filter(
    (i) => String(i.gl_code).startsWith("2") || String(i.gl_code).startsWith("RFE")
  );

  const total_selected_month_income = income_items.reduce((a, i) => a + Number(i.selected_month_actual || 0), 0);
  const total_selected_month_spend = expenditure_items.reduce((a, i) => a + Number(i.selected_month_actual || 0), 0);
  const total_ytd_income = income_items.reduce((a, i) => a + Number(i.ytd || 0), 0);
  const total_ytd_income_budget = income_items.reduce((a, i) => a + Number(i.budget_ytd || 0), 0);
  const total_ytd_expenditure = expenditure_items.reduce((a, i) => a + Number(i.ytd || 0), 0);
  const total_ytd_expenditure_budget = expenditure_items.reduce((a, i) => a + Number(i.budget_ytd || 0), 0);

  const over_budget_expenditure = expenditure_items
    .filter((i) => Number(i.ytd) > Number(i.budget_ytd))
    .map((i) => ({
      ...i,
      variance: Math.round(Number(i.ytd) - Number(i.budget_ytd)),
      ytd_pct: Number(i.budget_ytd) > 0 ? Math.round((Number(i.ytd) / Number(i.budget_ytd)) * 100) : 0,
    }))
    .sort((a, b) => b.variance - a.variance);

  const under_budget_income = income_items
    .filter((i) => Number(i.ytd) < Number(i.budget_ytd))
    .map((i) => ({
      ...i,
      variance: Math.round(Number(i.budget_ytd) - Number(i.ytd)),
      ytd_pct: Number(i.budget_ytd) > 0 ? Math.round((Number(i.ytd) / Number(i.budget_ytd)) * 100) : 0,
    }))
    .sort((a, b) => b.variance - a.variance);

  const total_expenditure_overrun = over_budget_expenditure.reduce((a, i) => a + i.variance, 0);
  const total_expenditure_variance = total_ytd_expenditure - total_ytd_expenditure_budget;

  let ai_analysis = cachedAnalysis;
  const is_cached = Boolean(cachedAnalysis);

  if (!ai_analysis) {
    const apiKey = process.env.GEMINI_API_KEY;
    let promptRow = null;
    if (hasDatabase()) {
      const rows = await query(
        "SELECT prompt_template, selected_model FROM public.system_prompts WHERE LOWER(process) = LOWER('expenditure_expose') AND is_active = TRUE"
      );
      promptRow = rows[0] || null;
    } else {
      promptRow = state.system_prompts.find(
        (p) => p.process.toLowerCase() === "expenditure_expose" && p.is_active
      );
    }

    if (apiKey && promptRow?.prompt_template) {
      try {
        const ai = new GoogleGenAI({ apiKey });
        const incomeSummary = income_items
          .map((i) => `- GL ${i.gl_code} (${i.description}): R${formatZAR(i.selected_month_actual)}`)
          .join("\n");
        const expSummary = expenditure_items
          .map((i) => `- GL ${i.gl_code} (${i.description}): R${formatZAR(i.selected_month_actual)}`)
          .join("\n");
        const promptText = promptRow.prompt_template
          .replaceAll("{month_label}", monthLabel)
          .replaceAll("{total_selected_month_income}", String(total_selected_month_income))
          .replaceAll("{total_selected_month_spend}", String(total_selected_month_spend))
          .replaceAll("{income_summary}", incomeSummary)
          .replaceAll("{expenditure_summary}", expSummary)
          .replaceAll("{total_ytd_income}", formatZAR(total_ytd_income))
          .replaceAll("{total_ytd_expenditure}", formatZAR(total_ytd_expenditure))
          .replaceAll("{total_expenditure_overrun}", formatZAR(total_expenditure_overrun))
          .replaceAll("{total_expenditure_variance}", formatZAR(total_expenditure_variance));
        const response = await ai.models.generateContent({
          model: promptRow.selected_model || "gemini-2.5-flash",
          contents: promptText,
        });
        ai_analysis = response.text || "No commentary returned.";
        if (hasDatabase()) {
          await query(
            `INSERT INTO public.expenditure_ai_cache (month_code, analysis_text)
             VALUES ($1, $2)
             ON CONFLICT (month_code) DO UPDATE SET analysis_text = EXCLUDED.analysis_text, created_at = CURRENT_TIMESTAMP`,
            [selected_month, ai_analysis]
          );
        } else {
          state.expenditure_ai_cache.set(selected_month, ai_analysis);
        }
      } catch (err) {
        ai_analysis = `AI Analysis temporarily unavailable: ${err.message}`;
      }
    } else {
      ai_analysis = "AI analysis is unavailable (GEMINI_API_KEY not configured or prompt disabled).";
    }
  }

  res.render("expenditure_expose", {
    income_items,
    expenditure_items,
    over_budget_expenditure,
    under_budget_income,
    total_ytd_income,
    total_ytd_income_budget,
    total_ytd_expenditure,
    total_ytd_expenditure_budget,
    total_selected_month_income,
    total_selected_month_spend,
    total_expenditure_overrun,
    total_expenditure_variance,
    selected_month,
    allowed_months,
    has_period_snapshot,
    is_latest_month,
    report_url,
    report_url_label,
    ai_analysis,
    is_cached,
    grouped_audit,
    category_totals,
    linkable_pos,
    messages,
    formatZAR,
    firebaseConfig: getFirebaseClientConfig(),
  });
});

function verifySameOriginRequest(req) {
  const xrw = String(req.headers["x-requested-with"] || "").trim();
  if (xrw === "XMLHttpRequest") return true;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim().toLowerCase();
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === host;
  } catch {
    return false;
  }
}

router.get("/api/expenditure/pos", async (req, res) => {
  try {
    if (hasDatabase()) {
      const pos = await fetchLinkablePos(query);
      return res.json({ ok: true, pos });
    }
    const pos = (state.po_log || []).map((po) => ({
      po_number: String(po.po_number || "").trim(),
      description: po.description || "",
      gl_code: po.gl_code || "",
      estimated_cost: Number(po.estimated_cost || 0),
      recommended_vendor: po.recommended_vendor || "",
      submission_status: po.submission_status || "",
      calculated_approval_status: po.calculated_approval_status || "",
      quotes_provided: Number(po.quotes_provided || 0),
      dynamic_min_quotes: Number(po.dynamic_min_quotes || 0),
      matrix_category: po.approval_requirement || "",
      po_date: formatDateInput(po.po_date),
      is_approved: isPoApproved(po),
    }));
    return res.json({ ok: true, pos });
  } catch (err) {
    console.error("[Fetch Linkable POs Error]", err);
    return res.status(500).json({ error: `Could not load POs: ${err.message}` });
  }
});

router.post("/api/expenditure/link-po", async (req, res) => {
  if (!verifySameOriginRequest(req)) {
    return res.status(403).json({ error: "Cross-origin request rejected." });
  }
  try {
    const rawDate = formatDateInput(req.body?.transaction_date || "");
    const txText = String(req.body?.transaction_text || "").trim();
    const rawAmount = Number(req.body?.amount);
    const rawPoNumber = String(req.body?.po_number || "").trim();
    const glCode = req.body?.gl_code ? String(req.body.gl_code).trim().slice(0, 32) : null;
    const notes = String(req.body?.notes || "").trim().slice(0, 500);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
      return res.status(400).json({ error: "Valid transaction date (YYYY-MM-DD) is required." });
    }
    if (!txText) {
      return res.status(400).json({ error: "Transaction description is required." });
    }
    if (!Number.isFinite(rawAmount)) {
      return res.status(400).json({ error: "Valid transaction amount is required." });
    }
    if (!rawPoNumber) {
      return res.status(400).json({ error: "Please select a Purchase Order to link." });
    }

    const normalizedAmount = Number(normalizeTxAmount(rawAmount));
    const linkedBy = String(req.session?.user_email || "user").trim();

    if (hasDatabase()) {
      await ensureCashbookPoLinksTable(query);
      const pos = await fetchLinkablePos(query);
      const matchedPo = pos.find(
        (p) => p.po_number.toUpperCase() === rawPoNumber.toUpperCase()
      );
      if (!matchedPo) {
        return res.status(404).json({ error: `Purchase Order "${rawPoNumber}" was not found.` });
      }

      await query(
        `INSERT INTO public.cashbook_po_links
           (transaction_date, transaction_text, amount, gl_code, po_number, linked_by, notes, created_at, updated_at)
         VALUES ($1::date, $2, $3::numeric, $4, $5, $6, $7, NOW(), NOW())
         ON CONFLICT (transaction_date, transaction_text, amount) DO UPDATE SET
           gl_code = COALESCE(EXCLUDED.gl_code, public.cashbook_po_links.gl_code),
           po_number = EXCLUDED.po_number,
           linked_by = EXCLUDED.linked_by,
           notes = EXCLUDED.notes,
           updated_at = NOW()`,
        [rawDate, txText, normalizedAmount, glCode, matchedPo.po_number, linkedBy, notes || null]
      );

      try {
        await query(
          `INSERT INTO public.workflow_control_log
             (po_number, action_type, actor_email, system_notes, timestamp)
           VALUES ($1, $2, $3, $4, NOW())`,
          [
            matchedPo.po_number,
            "Expenditure Linked",
            linkedBy,
            `Linked cashbook entry (${rawDate} | ${txText} | R ${normalizedAmount.toFixed(2)})${notes ? ` — ${notes}` : ""}`,
          ]
        );
      } catch (logErr) {
        console.warn("[Link PO Audit Log Skipped]", logErr.message);
      }

      const evaluated = evaluateLinkedPoCompliance({ min_quotes_required: 0 }, matchedPo);
      req.session.flash = [
        {
          category: evaluated.compliance_verdict === "COMPLIANT" ? "info" : "danger",
          text: `Linked "${txText}" to ${matchedPo.po_number} — Status: ${evaluated.compliance_verdict}.`,
        },
      ];
      return res.json({ ok: true, link: evaluated });
    }

    const memPo = (state.po_log || []).find(
      (p) => String(p.po_number || "").trim().toUpperCase() === rawPoNumber.toUpperCase()
    );
    if (!memPo) {
      return res.status(404).json({ error: `Purchase Order "${rawPoNumber}" was not found.` });
    }

    const key = txLinkKey(rawDate, txText, normalizedAmount);
    const existingIdx = state.cashbook_po_links.findIndex(
      (l) => txLinkKey(l.transaction_date, l.transaction_text, l.amount) === key
    );
    const linkRecord = {
      transaction_date: rawDate,
      transaction_text: txText,
      amount: normalizedAmount,
      gl_code: glCode,
      po_number: memPo.po_number,
      linked_by: linkedBy,
      notes,
      updated_at: new Date().toISOString(),
    };
    if (existingIdx >= 0) state.cashbook_po_links[existingIdx] = linkRecord;
    else state.cashbook_po_links.push(linkRecord);

    const evaluated = evaluateLinkedPoCompliance({ min_quotes_required: 0 }, {
      ...memPo,
      matrix_category: memPo.approval_requirement || "",
      dynamic_min_quotes: memPo.dynamic_min_quotes || 0,
    });
    req.session.flash = [
      {
        category: evaluated.compliance_verdict === "COMPLIANT" ? "info" : "danger",
        text: `Linked "${txText}" to ${memPo.po_number} — Status: ${evaluated.compliance_verdict}.`,
      },
    ];
    return res.json({ ok: true, link: evaluated });
  } catch (err) {
    console.error("[Link PO Error]", err);
    return res.status(500).json({ error: `Failed to link PO: ${err.message}` });
  }
});

router.post("/api/expenditure/unlink-po", async (req, res) => {
  if (!verifySameOriginRequest(req)) {
    return res.status(403).json({ error: "Cross-origin request rejected." });
  }
  try {
    const rawDate = formatDateInput(req.body?.transaction_date || "");
    const txText = String(req.body?.transaction_text || "").trim();
    const rawAmount = Number(req.body?.amount);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate) || !txText || !Number.isFinite(rawAmount)) {
      return res.status(400).json({ error: "Valid transaction identifiers are required to unlink." });
    }
    const normalizedAmount = Number(normalizeTxAmount(rawAmount));

    if (hasDatabase()) {
      await ensureCashbookPoLinksTable(query);
      await query(
        `DELETE FROM public.cashbook_po_links
         WHERE transaction_date = $1::date
           AND TRIM(transaction_text) = TRIM($2)
           AND amount = $3::numeric`,
        [rawDate, txText, normalizedAmount]
      );
    } else {
      const key = txLinkKey(rawDate, txText, normalizedAmount);
      state.cashbook_po_links = state.cashbook_po_links.filter(
        (l) => txLinkKey(l.transaction_date, l.transaction_text, l.amount) !== key
      );
    }

    req.session.flash = [
      {
        category: "info",
        text: `Removed manual PO link for "${txText}".`,
      },
    ];
    return res.json({ ok: true });
  } catch (err) {
    console.error("[Unlink PO Error]", err);
    return res.status(500).json({ error: `Failed to remove PO link: ${err.message}` });
  }
});

router.get("/expenditure_expose/refresh/:month", async (req, res) => {
  const allowed_months = await getAllowedMonths();
  const month = req.params.month;
  if (allowed_months[month]) {
    if (hasDatabase()) {
      await query("DELETE FROM public.expenditure_ai_cache WHERE month_code = $1", [month]);
    } else {
      state.expenditure_ai_cache.delete(month);
    }
    req.session.flash = [
      { category: "info", text: `AI commentary cache cleared for ${allowed_months[month]}. Re-generating...` },
    ];
  }
  res.redirect(`/expenditure_expose?month=${encodeURIComponent(month)}`);
});

export default router;
