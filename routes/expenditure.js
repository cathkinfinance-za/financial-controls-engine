import fs from "fs";
import path from "path";
import { Router } from "express";
import { GoogleGenAI } from "@google/genai";
import { state, formatZAR, hasDatabase, query, formatDateInput } from "../db.js";
import { ensureDecToNovReconciled } from "../services/reconcile_period.js";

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
  const months = {};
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
          months[key] = label;
        }
      }
    } catch (err) {
      console.error("Error fetching allowed months:", err);
    }
  } else {
    for (const r of state.weconnectu_report_logs) {
      months[r.key] = r.label;
    }
  }

  if (Object.keys(months).length === 0) {
    return {
      oct_2026: "October 2026",
      sep_2026: "September 2026",
      aug_2026: "August 2026",
    };
  }
  return months;
}

router.get("/expenditure_expose", async (req, res) => {
  const reconcileResult = await ensureDecToNovReconciled();
  const allowed_months = await getAllowedMonths();
  const keys = Object.keys(allowed_months);
  const defaultMonth = keys[0] || "oct_2026";
  const selected_month = allowed_months[req.query.month] ? req.query.month : defaultMonth;
  const monthLabel = allowed_months[selected_month];

  const messages = req.session.flash ? [...req.session.flash] : [];
  req.session.flash = [];
  if (reconcileResult?.status === "error" && reconcileResult.error) {
    messages.push({ category: "danger", text: `Period sync check failed: ${reconcileResult.error}` });
  }

  let all_items = [];
  let cachedAnalysis = null;
  let rawAudit = [];
  let report_url = "https://app.weconnectu.co.za";
  let report_url_label = monthLabel;

  if (hasDatabase()) {
    try {
      const cacheRows = await query(
        "SELECT analysis_text FROM public.expenditure_ai_cache WHERE month_code = $1",
        [selected_month]
      );
      if (cacheRows[0]) cachedAnalysis = cacheRows[0].analysis_text;

      // Whitelisted column identifier strictly validated against /^[a-z]{3}_\d{4}$/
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

      const latestUrlRows = await query(
        `SELECT report_month, report_url
         FROM public.weconnectu_report_logs
         WHERE report_url IS NOT NULL
           AND TRIM(report_url) <> ''
           AND report_url NOT ILIKE '%airtable.com%'
         ORDER BY report_month DESC
         LIMIT 1`
      );
      if (latestUrlRows[0]?.report_url) {
        report_url = latestUrlRows[0].report_url;
        const ldt = new Date(latestUrlRows[0].report_month);
        if (!Number.isNaN(ldt.getTime())) {
          report_url_label = `${FULL_MONTHS[ldt.getUTCMonth()]} ${ldt.getUTCFullYear()}`;
        }
      } else {
        const urlRows = await query(
          `SELECT report_url
           FROM public.weconnectu_report_logs
           WHERE report_month = $1
             AND report_url IS NOT NULL
             AND TRIM(report_url) <> ''
             AND report_url NOT ILIKE '%airtable.com%'`,
          [`${targetYear}-${String(targetMonth).padStart(2, "0")}-01`]
        );
        if (urlRows[0]?.report_url) {
          report_url = urlRows[0].report_url;
        }
      }
    } catch (err) {
      messages.push({ category: "danger", text: `Database error: ${err.message}` });
    }
  } else {
    all_items = state.master_budget
      .filter((item) => !String(item.gl_code).endsWith("/000"))
      .sort((a, b) => a.gl_code.localeCompare(b.gl_code))
      .map((item) => ({ ...item, selected_month_actual: Number(item[selected_month] || 0) }));
    cachedAnalysis = state.expenditure_ai_cache.get(selected_month) || null;
    const latestLog =
      state.weconnectu_report_logs.find((r) => r.report_url && r.report_url.trim()) ||
      state.weconnectu_report_logs[0];
    if (latestLog?.report_url) {
      report_url = latestLog.report_url;
      report_url_label = latestLog.label || monthLabel;
    }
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
    report_url,
    report_url_label,
    ai_analysis,
    is_cached,
    grouped_audit,
    category_totals,
    messages,
    formatZAR,
    firebaseConfig: getFirebaseClientConfig(),
  });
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
