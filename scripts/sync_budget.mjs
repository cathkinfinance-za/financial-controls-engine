import "dotenv/config";
import { hasDatabase, query } from "../db.js";
import {
  buildMonthMeta,
  fetchReportDocument,
  parseHtmlReportDeterministic,
  parseCsvReportDeterministic,
  extractWithGeminiFallback,
} from "../services/report_parser.js";
import {
  getLatestLoggedPeriod,
  upsertMonthlySnapshots,
  compareMonthCodes,
  deduplicateBudgetRows,
} from "../services/budget_snapshots.js";

async function resolveTargetReport() {
  const envUrl = (process.env.WECONNECTU_URL || "").trim();
  if (envUrl) {
    return { url: envUrl, periodMeta: null };
  }
  const rows = await query(
    `SELECT report_month, report_url
     FROM public.weconnectu_report_logs
     WHERE report_url IS NOT NULL AND TRIM(report_url) <> ''
     ORDER BY report_month DESC
     LIMIT 1`
  );
  if (!rows[0]?.report_url) {
    throw new Error("No WECONNECTU_URL secret set and no rows found in weconnectu_report_logs.");
  }
  const dt = new Date(rows[0].report_month);
  const periodMeta = !Number.isNaN(dt.getTime())
    ? buildMonthMeta(dt.getUTCFullYear(), dt.getUTCMonth())
    : null;
  return { url: rows[0].report_url.trim(), periodMeta };
}

async function tryPlaywrightHtml(url) {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: "networkidle", timeout: 45000 });
      return await page.content();
    } finally {
      await browser.close();
    }
  } catch {
    return null;
  }
}

async function main() {
  if (!hasDatabase()) {
    throw new Error("DATABASE_URL secret is not configured.");
  }

  const { url, periodMeta } = await resolveTargetReport();
  console.log(`Syncing Master Budget from: ${url}`);

  const fetched = await fetchReportDocument(url);
  let parsed;

  if (fetched.contentType.includes("application/pdf")) {
    parsed = await extractWithGeminiFallback({
      pdfBuffer: fetched.buffer,
      periodHint: periodMeta?.monthLabel || "",
    });
  } else if (fetched.contentType.includes("text/csv")) {
    parsed = parseCsvReportDeterministic(fetched.buffer.toString("utf8"));
  } else {
    let html = fetched.buffer.toString("utf8");
    parsed = parseHtmlReportDeterministic(html);

    if (parsed.budgetRows.length === 0) {
      const renderedHtml = await tryPlaywrightHtml(fetched.finalUrl);
      if (renderedHtml) {
        parsed = parseHtmlReportDeterministic(renderedHtml);
      }
    }

    if (parsed.budgetRows.length === 0 && parsed.extractedText && process.env.GEMINI_API_KEY) {
      parsed = await extractWithGeminiFallback({
        text: parsed.extractedText,
        periodHint: periodMeta?.monthLabel || "",
      });
    }
  }

  const finalPeriod = periodMeta || parsed.detectedPeriod;
  if (!finalPeriod || !/^[a-z]{3}_\d{4}$/.test(finalPeriod.monthKey)) {
    throw new Error("Could not determine valid target month column for master_budget.");
  }

  if (parsed.budgetRows.length === 0) {
    throw new Error("No budget GL rows were extracted from the WeConnectU report.");
  }

  const monthCol = finalPeriod.monthKey;
  const latestPeriod = await getLatestLoggedPeriod(query);
  const isLatestOrNewer = !latestPeriod || compareMonthCodes(monthCol, latestPeriod.monthCode) >= 0;
  const cleanBudgetRows = deduplicateBudgetRows(parsed.budgetRows);

  await upsertMonthlySnapshots(query, {
    monthCol,
    reportMonthDate: finalPeriod.reportMonthDate,
    budgetRows: cleanBudgetRows,
  });

  await query(
    `ALTER TABLE public.master_budget ADD COLUMN IF NOT EXISTS "${monthCol}" numeric DEFAULT 0`
  );

  let count = 0;
  for (const row of cleanBudgetRows) {
    let updated;
    if (isLatestOrNewer) {
      updated = await query(
        `UPDATE public.master_budget
         SET description = COALESCE(NULLIF($2, ''), description),
             "${monthCol}" = $3::numeric,
             ytd = $4::numeric,
             budget_ytd = $5::numeric,
             variance = $6::numeric,
             total_budget = CASE WHEN $7::numeric > 0::numeric THEN $7::numeric ELSE COALESCE(total_budget, 0::numeric) END
         WHERE gl_code = $1
         RETURNING id`,
        [
          row.gl_code,
          row.description,
          row.month_actual,
          row.ytd,
          row.budget_ytd,
          row.variance,
          row.total_budget,
        ]
      );
    } else {
      updated = await query(
        `UPDATE public.master_budget
         SET description = COALESCE(NULLIF($2, ''), description),
             "${monthCol}" = $3::numeric
         WHERE gl_code = $1
         RETURNING id`,
        [row.gl_code, row.description, row.month_actual]
      );
    }

    if (updated.length === 0) {
      await query(
        `INSERT INTO public.master_budget
         (gl_code, description, "${monthCol}", ytd, budget_ytd, variance, total_budget)
         VALUES ($1, $2, $3::numeric, $4::numeric, $5::numeric, $6::numeric, $7::numeric)`,
        [
          row.gl_code,
          row.description,
          row.month_actual,
          isLatestOrNewer ? row.ytd : 0,
          isLatestOrNewer ? row.budget_ytd : 0,
          isLatestOrNewer ? row.variance : 0,
          row.total_budget,
        ]
      );
    }
    count++;
  }

  await query("DELETE FROM public.expenditure_ai_cache WHERE month_code = $1", [monthCol]);

  try {
    await query(
      `INSERT INTO public.automation_logs (timestamp, process_name, message)
       VALUES (NOW(), $1, $2)`,
      ["budget_sync", `Synced ${count} master_budget rows for ${finalPeriod.monthLabel}`]
    );
  } catch (err) {
    console.warn("automation_logs insert skipped:", err.message);
  }

  console.log(`Synced ${count} master_budget GL rows for ${finalPeriod.monthLabel} (${monthCol}).`);
}

main().catch((err) => {
  console.error("sync_budget failed:", err.message);
  process.exit(1);
});
