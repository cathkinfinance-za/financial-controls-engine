import crypto from "crypto";
import { Router } from "express";
import multer from "multer";
import { state, hasDatabase, query } from "../db.js";
import {
  detectReportPeriod,
  extractEmailBodiesFromGmailMessage,
  extractReportLinksFromEmail,
  fetchReportDocument,
  validateSafeExternalUrl,
  detectHtmlAccessBlock,
  parseHtmlReportDeterministic,
  parseCsvReportDeterministic,
  extractWithGeminiFallback,
  resolveCashbookAllowedTypes,
  mapCashbookTransactionType,
  prepareUniqueCashbookRows,
} from "../services/report_parser.js";
import {
  getLatestLoggedPeriod,
  upsertMonthlySnapshots,
  compareMonthCodes,
  isGenericReportUrl,
  buildFallbackReportUrl,
  deduplicateBudgetRows,
} from "../services/budget_snapshots.js";

const router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
});

// Bounded in-memory preview staging cache (previewId -> staged payload)
const previewCache = new Map();

function savePreview(payload) {
  const now = Date.now();
  for (const [key, item] of previewCache.entries()) {
    if (now - item.createdAt > 30 * 60 * 1000) {
      previewCache.delete(key);
    }
  }
  if (previewCache.size >= 50) {
    const oldestKey = previewCache.keys().next().value;
    if (oldestKey) previewCache.delete(oldestKey);
  }
  const previewId = crypto.randomUUID();
  previewCache.set(previewId, { ...payload, previewId, createdAt: now });
  return previewId;
}

function getHeaderValue(headers, name) {
  const found = (headers || []).find(
    (h) => String(h.name || "").toLowerCase() === name.toLowerCase()
  );
  return found ? String(found.value || "") : "";
}

router.post("/api/reports/gmail-scan", async (req, res) => {
  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ") || authHeader.length < 15) {
    return res.status(401).json({ error: "Google sign-in required to scan Gmail." });
  }

  const searchQuery =
    typeof req.body?.query === "string" && req.body.query.trim()
      ? req.body.query.trim()
      : 'Community Report OR "Cathkin Estate" OR WeConnectU';

  try {
    const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(
      searchQuery
    )}&maxResults=12`;

    const listRes = await fetch(listUrl, {
      headers: { Authorization: authHeader },
    });

    if (listRes.status === 401 || listRes.status === 403) {
      return res.status(401).json({
        error: "Gmail authorization expired or was revoked. Please sign in with Google again.",
      });
    }
    if (!listRes.ok) {
      const errBody = await listRes.text().catch(() => "");
      return res.status(listRes.status).json({
        error: `Gmail API error (${listRes.status}): ${errBody.slice(0, 200)}`,
      });
    }

    const listData = await listRes.json();
    const messageRefs = Array.isArray(listData.messages) ? listData.messages : [];
    if (messageRefs.length === 0) {
      return res.json({ messages: [] });
    }

    const details = await Promise.all(
      messageRefs.slice(0, 10).map(async (ref) => {
        const msgRes = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(
            ref.id
          )}?format=full`,
          { headers: { Authorization: authHeader } }
        );
        if (!msgRes.ok) return null;
        const msg = await msgRes.json();
        const headers = msg.payload?.headers || [];
        const subject = getHeaderValue(headers, "Subject") || "(No Subject)";
        const from = getHeaderValue(headers, "From");
        const dateHeader = getHeaderValue(headers, "Date");
        const { html, text } = extractEmailBodiesFromGmailMessage(msg.payload);
        const extracted = extractReportLinksFromEmail({ html, text, subject });

        return {
          id: msg.id,
          subject,
          from,
          date: dateHeader,
          snippet: msg.snippet || "",
          communityReportUrl: extracted.communityReportUrl,
          levyRollUrl: extracted.levyRollUrl,
          period: extracted.period,
          internalDate: Number(msg.internalDate || 0),
        };
      })
    );

    const valid = details
      .filter(Boolean)
      .sort((a, b) => {
        // Prioritize messages that actually contain a Community Report URL, then newest
        const aScore = a.communityReportUrl ? 1 : 0;
        const bScore = b.communityReportUrl ? 1 : 0;
        if (aScore !== bScore) return bScore - aScore;
        return b.internalDate - a.internalDate;
      });

    return res.json({ messages: valid });
  } catch (err) {
    console.error("[Gmail Scan Error]", err);
    return res.status(500).json({ error: `Failed to scan Gmail: ${err.message}` });
  }
});

router.post("/api/reports/preview", upload.single("reportFile"), async (req, res) => {
  try {
    const rawUrl = (req.body?.reportUrl || "").trim();
    const rawEmailText = (req.body?.emailText || "").trim();
    const explicitMonth = (req.body?.targetMonth || "").trim();
    const file = req.file || null;

    let resolvedUrl = rawUrl;
    let periodHintText = rawEmailText;
    let levyRollUrl = null;

    if (!resolvedUrl && rawEmailText) {
      const emailParsed = extractReportLinksFromEmail({
        html: /<[a-z][\s\S]*>/i.test(rawEmailText) ? rawEmailText : "",
        text: rawEmailText,
      });
      resolvedUrl = emailParsed.communityReportUrl || "";
      levyRollUrl = emailParsed.levyRollUrl || null;
    }

    let sourceType = "url";
    let budgetRows = [];
    let cashbookRows = [];
    let detectedPeriod = null;
    let parserMethod = "deterministic";
    let extractedTextForFallback = "";
    let pdfBufferForFallback = null;

    if (file) {
      sourceType = "upload";
      const fileName = (file.originalname || "").toLowerCase();
      const mime = (file.mimetype || "").toLowerCase();
      periodHintText = `${fileName}\n${periodHintText}`;

      if (mime === "application/pdf" || fileName.endsWith(".pdf")) {
        parserMethod = "gemini-pdf";
        pdfBufferForFallback = file.buffer;
        const aiResult = await extractWithGeminiFallback({
          pdfBuffer: pdfBufferForFallback,
          periodHint: explicitMonth || periodHintText,
        });
        budgetRows = aiResult.budgetRows;
        cashbookRows = aiResult.cashbookRows;
        detectedPeriod = aiResult.detectedPeriod;
      } else if (mime.includes("csv") || fileName.endsWith(".csv")) {
        parserMethod = "deterministic-csv";
        const csvText = file.buffer.toString("utf8");
        const parsed = parseCsvReportDeterministic(csvText);
        budgetRows = parsed.budgetRows;
        cashbookRows = parsed.cashbookRows;
        detectedPeriod = parsed.detectedPeriod;
        extractedTextForFallback = parsed.extractedText;
      } else {
        parserMethod = "deterministic-html";
        let html = file.buffer.toString("utf8");
        if (fileName.endsWith(".mhtml") || (/MIME-Version:/i.test(html.slice(0, 600)) && /Content-Type:\s*text\/html/i.test(html))) {
          const htmlPartMatch = html.match(/Content-Type:\s*text\/html[\s\S]*?\r?\n\r?\n([\s\S]*?)(?:\r?\n--[A-Za-z0-9_=-]+|$)/i);
          if (htmlPartMatch) {
            html = htmlPartMatch[1]
              .replace(/=\r?\n/g, "")
              .replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
          }
        }
        const parsed = parseHtmlReportDeterministic(html);
        budgetRows = parsed.budgetRows;
        cashbookRows = parsed.cashbookRows;
        detectedPeriod = parsed.detectedPeriod;
        extractedTextForFallback = parsed.extractedText;
      }
    } else if (resolvedUrl) {
      let fetched;
      try {
        fetched = await fetchReportDocument(resolvedUrl);
      } catch (fetchErr) {
        if ([401, 403, 406, 429].includes(fetchErr.statusCode)) {
          return res.status(422).json({
            requiresUploadFallback: true,
            resolvedUrl: fetchErr.finalUrl || resolvedUrl,
            error: `The report server blocked automated download (HTTP ${fetchErr.statusCode}). Open the report link in your browser, save the loaded page as HTML or PDF, and upload it below.`,
          });
        }
        throw fetchErr;
      }
      resolvedUrl = fetched.finalUrl;

      if (fetched.contentType.includes("application/pdf")) {
        parserMethod = "gemini-pdf";
        const aiResult = await extractWithGeminiFallback({
          pdfBuffer: fetched.buffer,
          periodHint: explicitMonth || periodHintText,
        });
        budgetRows = aiResult.budgetRows;
        cashbookRows = aiResult.cashbookRows;
        detectedPeriod = aiResult.detectedPeriod;
      } else if (fetched.contentType.includes("text/csv")) {
        parserMethod = "deterministic-csv";
        const parsed = parseCsvReportDeterministic(fetched.buffer.toString("utf8"));
        budgetRows = parsed.budgetRows;
        cashbookRows = parsed.cashbookRows;
        detectedPeriod = parsed.detectedPeriod;
        extractedTextForFallback = parsed.extractedText;
      } else {
        const html = fetched.buffer.toString("utf8");
        const blockReason = detectHtmlAccessBlock(html);
        if (blockReason) {
          return res.status(422).json({
            requiresUploadFallback: true,
            resolvedUrl,
            error: blockReason,
          });
        }
        const parsed = parseHtmlReportDeterministic(html);
        budgetRows = parsed.budgetRows;
        cashbookRows = parsed.cashbookRows;
        detectedPeriod = parsed.detectedPeriod;
        extractedTextForFallback = parsed.extractedText;
      }
    } else {
      return res.status(400).json({
        error:
          "Please select a Community Report email from Gmail, paste the Community Report URL, or upload a saved HTML/CSV/PDF report file.",
      });
    }

    // If deterministic HTML/CSV parsing found zero rows and we have readable text, try Gemini structured extraction
    if (
      budgetRows.length === 0 &&
      cashbookRows.length === 0 &&
      extractedTextForFallback &&
      extractedTextForFallback.length > 80 &&
      process.env.GEMINI_API_KEY
    ) {
      parserMethod = "gemini-text-fallback";
      const aiResult = await extractWithGeminiFallback({
        text: extractedTextForFallback,
        periodHint: explicitMonth || periodHintText,
      });
      budgetRows = aiResult.budgetRows;
      cashbookRows = aiResult.cashbookRows;
      if (!detectedPeriod) detectedPeriod = aiResult.detectedPeriod;
    }

    if (explicitMonth) {
      detectedPeriod = detectReportPeriod(explicitMonth, explicitMonth);
    } else if (!detectedPeriod || detectedPeriod.isFallback) {
      const hintPeriod = periodHintText ? detectReportPeriod(periodHintText, null, { allowFallback: false }) : null;
      if (hintPeriod) {
        detectedPeriod = hintPeriod;
      } else if (!detectedPeriod) {
        detectedPeriod = detectReportPeriod(periodHintText);
      }
    }

    if (budgetRows.length === 0 && cashbookRows.length === 0) {
      return res.status(422).json({
        requiresUploadFallback: true,
        resolvedUrl,
        error:
          "No budget GL lines or cashbook transactions could be extracted from that source. Try opening the report in your browser and uploading the saved HTML or PDF export.",
      });
    }

    const previewId = savePreview({
      userId: req.session.user_id,
      sourceType,
      reportUrl: resolvedUrl || "https://app.weconnectu.co.za",
      levyRollUrl,
      period: detectedPeriod,
      parserMethod,
      budgetRows,
      cashbookRows,
    });

    const incomeCount = budgetRows.filter(
      (r) => r.gl_code.startsWith("1") || r.gl_code.startsWith("RFI")
    ).length;
    const expenditureCount = budgetRows.filter(
      (r) => r.gl_code.startsWith("2") || r.gl_code.startsWith("RFE")
    ).length;

    return res.json({
      previewId,
      sourceType,
      parserMethod,
      reportUrl: resolvedUrl || "",
      levyRollUrl,
      period: detectedPeriod,
      counts: {
        budgetTotal: budgetRows.length,
        incomeCount,
        expenditureCount,
        cashbookCount: cashbookRows.length,
      },
      sampleBudgetRows: budgetRows.slice(0, 8),
      sampleCashbookRows: cashbookRows.slice(0, 8),
    });
  } catch (err) {
    console.error("[Report Preview Error]", err);
    return res.status(500).json({ error: `Extraction failed: ${err.message}` });
  }
});

router.post("/api/reports/commit", async (req, res) => {
  try {
    const { previewId, targetMonth, reportUrl } = req.body || {};
    const staged = previewCache.get(previewId);

    if (!staged || staged.userId !== req.session.user_id) {
      return res.status(404).json({
        error: "Preview session expired or not found. Please run Extract & Preview again.",
      });
    }

    const finalPeriod = targetMonth
      ? detectReportPeriod(targetMonth, targetMonth)
      : staged.period;

    if (!finalPeriod || !/^[a-z]{3}_\d{4}$/.test(finalPeriod.monthKey)) {
      return res.status(400).json({ error: "Invalid target report month." });
    }

    const candidateUrl = (reportUrl || staged.reportUrl || "").trim();
    const monthCol = finalPeriod.monthKey;
    let finalReportUrl = candidateUrl;
    let budgetUpdated = 0;
    let cashbookInserted = 0;
    let isLatestOrNewer = true;

    if (hasDatabase()) {
      const latestPeriod = await getLatestLoggedPeriod(query);
      isLatestOrNewer = !latestPeriod || compareMonthCodes(monthCol, latestPeriod.monthCode) >= 0;

      // 1. Upsert weconnectu_report_logs while preserving any existing real per-month URL
      const existingMonthRows = await query(
        `SELECT report_url
         FROM public.weconnectu_report_logs
         WHERE report_month = $1
         LIMIT 1`,
        [finalPeriod.reportMonthDate]
      );
      const existingMonthUrl = existingMonthRows[0]?.report_url
        ? String(existingMonthRows[0].report_url).trim()
        : "";

      if (isGenericReportUrl(finalReportUrl)) {
        finalReportUrl =
          existingMonthUrl && !isGenericReportUrl(existingMonthUrl)
            ? existingMonthUrl
            : buildFallbackReportUrl(monthCol);
      } else {
        await query(
          `DELETE FROM public.weconnectu_report_logs
           WHERE report_url = $1 AND report_month <> $2`,
          [finalReportUrl, finalPeriod.reportMonthDate]
        );
      }

      const updatedLog = await query(
        `UPDATE public.weconnectu_report_logs
         SET report_url = $2
         WHERE report_month = $1
         RETURNING report_month`,
        [finalPeriod.reportMonthDate, finalReportUrl]
      );
      if (updatedLog.length === 0) {
        await query(
          `INSERT INTO public.weconnectu_report_logs (report_month, report_url)
           VALUES ($1, $2)`,
          [finalPeriod.reportMonthDate, finalReportUrl]
        );
      }

      // 2. Sync per-month snapshot + master_budget (ensure dynamic monthly column exists)
      if (staged.budgetRows.length > 0) {
        const cleanBudgetRows = deduplicateBudgetRows(staged.budgetRows);

        await upsertMonthlySnapshots(query, {
          monthCol,
          reportMonthDate: finalPeriod.reportMonthDate,
          budgetRows: cleanBudgetRows,
        });

        await query(
          `ALTER TABLE public.master_budget ADD COLUMN IF NOT EXISTS "${monthCol}" numeric DEFAULT 0`
        );

        const colTypes = await query(
          `SELECT column_name, data_type
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'master_budget'`
        );
        const intCols = new Set(
          colTypes
            .filter((c) => ["integer", "bigint", "smallint"].includes(String(c.data_type).toLowerCase()))
            .map((c) => c.column_name)
        );
        const fitCol = (colName, val) => {
          const num = Number(val ?? 0);
          const safeNum = Number.isFinite(num) ? num : 0;
          return intCols.has(colName) ? Math.round(safeNum) : Number(safeNum.toFixed(2));
        };

        for (const row of cleanBudgetRows) {
          const mVal = fitCol(monthCol, row.month_actual);
          const ytdVal = fitCol("ytd", row.ytd);
          const bYtdVal = fitCol("budget_ytd", row.budget_ytd);
          const varVal = fitCol("variance", row.variance);
          const totVal = fitCol("total_budget", row.total_budget);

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
              [row.gl_code, row.description, mVal, ytdVal, bYtdVal, varVal, totVal]
            );
          } else {
            updated = await query(
              `UPDATE public.master_budget
               SET description = COALESCE(NULLIF($2, ''), description),
                   "${monthCol}" = $3::numeric
               WHERE gl_code = $1
               RETURNING id`,
              [row.gl_code, row.description, mVal]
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
                mVal,
                isLatestOrNewer ? ytdVal : 0,
                isLatestOrNewer ? bYtdVal : 0,
                isLatestOrNewer ? varVal : 0,
                totVal,
              ]
            );
          }
          budgetUpdated++;
        }
      }

      // 3. Sync cashbook_allocations idempotently over the synced date span
      if (staged.cashbookRows.length > 0) {
        const allowedTypes = await resolveCashbookAllowedTypes(query);
        const preparedCashbookRows = await prepareUniqueCashbookRows(query, staged.cashbookRows);
        const sortedDates = preparedCashbookRows
          .map((r) => r.transaction_date)
          .filter(Boolean)
          .sort();
        const minDate = sortedDates[0] || finalPeriod.reportMonthDate;
        const maxDate = sortedDates[sortedDates.length - 1] || finalPeriod.nextMonthDate;

        await query(
          `DELETE FROM public.cashbook_allocations
           WHERE transaction_date >= $1 AND transaction_date <= $2`,
          [minDate, maxDate]
        );

        const CHUNK_SIZE = 50;
        for (let i = 0; i < preparedCashbookRows.length; i += CHUNK_SIZE) {
          const chunk = preparedCashbookRows.slice(i, i + CHUNK_SIZE);
          const params = [];
          const valueClauses = chunk.map((row, idx) => {
            const base = idx * 7;
            params.push(
              row.transaction_date,
              row.transaction_text,
              Number(Number(row.amount || 0).toFixed(2)),
              mapCashbookTransactionType(row, allowedTypes),
              row.allocation_raw || null,
              row.gl_code || null,
              row.supplier_code || null
            );
            return `($${base + 1}, $${base + 2}, $${base + 3}::numeric, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, NOW())`;
          });
          await query(
            `INSERT INTO public.cashbook_allocations
             (transaction_date, transaction_text, amount, transaction_type, allocation_raw, gl_code, supplier_code, created_at)
             VALUES ${valueClauses.join(", ")}
             ON CONFLICT DO NOTHING`,
            params
          );
          cashbookInserted += chunk.length;
        }
      }

      // 4. Invalidate AI commentary cache for the synced month
      await query(
        "DELETE FROM public.expenditure_ai_cache WHERE month_code = $1",
        [monthCol]
      );

      // 5. Log execution in automation_logs (non-fatal if table schema differs)
      try {
        await query(
          `INSERT INTO public.automation_logs (timestamp, process_name, message)
           VALUES (NOW(), $1, $2)`,
          [
            "community_report_ingestion",
            `Synced ${finalPeriod.monthLabel}: ${budgetUpdated} budget GL rows, ${cashbookInserted} cashbook rows (${finalReportUrl})`,
          ]
        );
      } catch (logErr) {
        console.warn("automation_logs insert skipped:", logErr.message);
      }
    } else {
      // In-memory fallback update
      const sortedMemKeys = state.weconnectu_report_logs
        .map((r) => r.key)
        .filter((k) => /^[a-z]{3}_\d{4}$/.test(String(k || "")))
        .sort(compareMonthCodes);
      const latestMemKey = sortedMemKeys[sortedMemKeys.length - 1] || null;
      isLatestOrNewer = !latestMemKey || compareMonthCodes(monthCol, latestMemKey) >= 0;

      const existingLog = state.weconnectu_report_logs.find((r) => r.key === monthCol);
      if (isGenericReportUrl(finalReportUrl)) {
        finalReportUrl =
          existingLog?.report_url && !isGenericReportUrl(existingLog.report_url)
            ? existingLog.report_url
            : buildFallbackReportUrl(monthCol);
      }

      if (existingLog) {
        existingLog.report_url = finalReportUrl;
      } else {
        state.weconnectu_report_logs.unshift({
          report_month: finalPeriod.reportMonthDate,
          key: monthCol,
          label: finalPeriod.monthLabel,
          report_url: finalReportUrl,
        });
      }

      const cleanBudgetRows = deduplicateBudgetRows(staged.budgetRows);
      state.monthly_budget_snapshots.set(
        monthCol,
        cleanBudgetRows.map((row) => ({
          gl_code: row.gl_code,
          description: row.description,
          selected_month_actual: row.month_actual,
          ytd: row.ytd,
          budget_ytd: row.budget_ytd,
          variance: row.variance,
          total_budget: row.total_budget,
        }))
      );

      for (const row of cleanBudgetRows) {
        const existing = state.master_budget.find((b) => b.gl_code === row.gl_code);
        if (existing) {
          existing.description = row.description || existing.description;
          existing[monthCol] = row.month_actual;
          if (isLatestOrNewer) {
            existing.ytd = row.ytd;
            existing.budget_ytd = row.budget_ytd;
            existing.variance = row.variance;
            if (row.total_budget > 0) existing.total_budget = row.total_budget;
          }
        } else {
          state.master_budget.push({
            id: state.nextIds.master_budget++,
            gl_code: row.gl_code,
            description: row.description,
            [monthCol]: row.month_actual,
            ytd: isLatestOrNewer ? row.ytd : 0,
            budget_ytd: isLatestOrNewer ? row.budget_ytd : 0,
            variance: isLatestOrNewer ? row.variance : 0,
            total_budget: row.total_budget,
          });
        }
        budgetUpdated++;
      }

      for (const row of staged.cashbookRows) {
        state.cashbook_audit.push({
          id: state.nextIds.cashbook_audit++,
          ...row,
        });
        cashbookInserted++;
      }

      state.expenditure_ai_cache.delete(monthCol);
    }

    previewCache.delete(previewId);

    req.session.flash = [
      {
        category: "info",
        text: `Ingested ${finalPeriod.monthLabel} Community Report: updated ${budgetUpdated} budget line items, ${cashbookInserted} cashbook allocations, and logged report URL.`,
      },
    ];

    return res.json({
      ok: true,
      redirectUrl: `/expenditure_expose?month=${encodeURIComponent(monthCol)}`,
      summary: {
        monthKey: monthCol,
        monthLabel: finalPeriod.monthLabel,
        budgetUpdated,
        cashbookInserted,
      },
    });
  } catch (err) {
    console.error("[Report Commit Error]", err);
    return res.status(500).json({ error: `Failed to commit synced data: ${err.message}` });
  }
});

router.post("/api/reports/log-url", async (req, res) => {
  try {
    const rawUrl = (req.body?.reportUrl || "").trim();
    const targetMonth = (req.body?.targetMonth || "").trim();
    if (!rawUrl) {
      return res.status(400).json({ error: "Report URL is required." });
    }
    const safeUrl = await validateSafeExternalUrl(rawUrl);
    const period = detectReportPeriod(targetMonth, targetMonth);
    if (!period || !/^[a-z]{3}_\d{4}$/.test(period.monthKey)) {
      return res.status(400).json({ error: "Could not determine a valid report month." });
    }

    if (hasDatabase()) {
      await query(
        `DELETE FROM public.weconnectu_report_logs
         WHERE report_url = $1 AND report_month <> $2`,
        [safeUrl, period.reportMonthDate]
      );
      const updatedLog = await query(
        `UPDATE public.weconnectu_report_logs
         SET report_url = $2
         WHERE report_month = $1
         RETURNING report_month`,
        [period.reportMonthDate, safeUrl]
      );
      if (updatedLog.length === 0) {
        await query(
          `INSERT INTO public.weconnectu_report_logs (report_month, report_url)
           VALUES ($1, $2)`,
          [period.reportMonthDate, safeUrl]
        );
      }
      try {
        await query(
          `INSERT INTO public.automation_logs (timestamp, process_name, message)
           VALUES (NOW(), $1, $2)`,
          [
            "fetch_report_url",
            `Logged ${period.monthLabel} Community Report URL (${safeUrl})`,
          ]
        );
      } catch (logErr) {
        console.warn("automation_logs insert skipped:", logErr.message);
      }
    } else {
      state.weconnectu_report_logs = state.weconnectu_report_logs.filter(
        (r) => !(r.report_url === safeUrl && r.key !== period.monthKey)
      );
      const existingLog = state.weconnectu_report_logs.find((r) => r.key === period.monthKey);
      if (existingLog) {
        existingLog.report_url = safeUrl;
      } else {
        state.weconnectu_report_logs.unshift({
          key: period.monthKey,
          label: period.monthLabel,
          report_url: safeUrl,
        });
      }
    }

    req.session.flash = [
      {
        category: "info",
        text: `Logged ${period.monthLabel} WeConnectU Source Report link.`,
      },
    ];

    return res.json({
      ok: true,
      period,
      redirectUrl: `/expenditure_expose?month=${encodeURIComponent(period.monthKey)}`,
    });
  } catch (err) {
    console.error("[Report Log URL Error]", err);
    return res.status(400).json({ error: err.message || "Could not log report URL." });
  }
});

export default router;
