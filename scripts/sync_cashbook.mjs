import "dotenv/config";
import { hasDatabase, query } from "../db.js";
import {
  buildMonthMeta,
  fetchReportDocument,
  parseHtmlReportDeterministic,
  parseCsvReportDeterministic,
  extractWithGeminiFallback,
  resolveCashbookAllowedTypes,
  mapCashbookTransactionType,
  prepareUniqueCashbookRows,
} from "../services/report_parser.js";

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
  console.log(`Syncing Cashbook Allocations from: ${url}`);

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

    if (parsed.cashbookRows.length === 0) {
      const renderedHtml = await tryPlaywrightHtml(fetched.finalUrl);
      if (renderedHtml) {
        parsed = parseHtmlReportDeterministic(renderedHtml);
      }
    }

    if (parsed.cashbookRows.length === 0 && parsed.extractedText && process.env.GEMINI_API_KEY) {
      parsed = await extractWithGeminiFallback({
        text: parsed.extractedText,
        periodHint: periodMeta?.monthLabel || "",
      });
    }
  }

  if (parsed.cashbookRows.length === 0) {
    throw new Error("No cashbook allocation rows were extracted from the WeConnectU report.");
  }

  const allowedTypes = await resolveCashbookAllowedTypes(query);
  const preparedCashbookRows = await prepareUniqueCashbookRows(query, parsed.cashbookRows);
  const sortedDates = preparedCashbookRows
    .map((r) => r.transaction_date)
    .filter(Boolean)
    .sort();
  const minDate = sortedDates[0];
  const maxDate = sortedDates[sortedDates.length - 1];

  await query(
    `DELETE FROM public.cashbook_allocations
     WHERE transaction_date >= $1 AND transaction_date <= $2`,
    [minDate, maxDate]
  );

  let inserted = 0;
  for (const row of preparedCashbookRows) {
    await query(
      `INSERT INTO public.cashbook_allocations
       (transaction_date, transaction_text, amount, transaction_type, allocation_raw, gl_code, supplier_code, created_at)
       VALUES ($1, $2, $3::numeric, $4, $5, $6, $7, NOW())
       ON CONFLICT DO NOTHING`,
      [
        row.transaction_date,
        row.transaction_text,
        Number(Number(row.amount || 0).toFixed(2)),
        mapCashbookTransactionType(row, allowedTypes),
        row.allocation_raw || null,
        row.gl_code || null,
        row.supplier_code || null,
      ]
    );
    inserted++;
  }

  try {
    await query(
      `INSERT INTO public.automation_logs (timestamp, process_name, message)
       VALUES (NOW(), $1, $2)`,
      ["cashbook_sync", `Synced ${inserted} cashbook_allocations rows (${minDate} to ${maxDate})`]
    );
  } catch (err) {
    console.warn("automation_logs insert skipped:", err.message);
  }

  console.log(`Synced ${inserted} cashbook_allocations rows (${minDate} to ${maxDate}).`);
}

main().catch((err) => {
  console.error("sync_cashbook failed:", err.message);
  process.exit(1);
});
