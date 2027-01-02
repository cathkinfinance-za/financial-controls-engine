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
} from "../services/report_parser.js";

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
        const html = file.buffer.toString("utf8");
        const parsed = parseHtmlReportDeterministic(html);
        budgetRows = parsed.budgetRows;
        cashbookRows = parsed.cashbookRows;
        detectedPeriod = parsed.detectedPeriod;
        extractedTextForFallback = parsed.extractedText;
      }
    } else if (resolvedUrl) {
      const fetched = await fetchReportDocument(resolvedUrl);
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

    const finalReportUrl = (reportUrl || staged.reportUrl || "https://app.weconnectu.co.za").trim();
    const monthCol = finalPeriod.monthKey;
    let budgetUpdated = 0;
    let cashbookInserted = 0;

    if (hasDatabase()) {
      // 1. Upsert weconnectu_report_logs and clear any misclassified duplicate for the same URL
      await query(
        `DELETE FROM public.weconnectu_report_logs
         WHERE report_url = $1 AND report_month <> $2`,
        [finalReportUrl, finalPeriod.reportMonthDate]
      );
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

      // 2. Sync master_budget (ensure dynamic monthly column exists)
      if (staged.budgetRows.length > 0) {
        await query(
          `ALTER TABLE public.master_budget ADD COLUMN IF NOT EXISTS "${monthCol}" numeric DEFAULT 0`
        );

        for (const row of staged.budgetRows) {
          const updated = await query(
            `UPDATE public.master_budget
             SET description = COALESCE(NULLIF($2, ''), description),
                 "${monthCol}" = $3,
                 ytd = $4,
                 budget_ytd = $5,
                 variance = $6,
                 total_budget = CASE WHEN $7 > 0 THEN $7 ELSE COALESCE(total_budget, 0) END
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

          if (updated.length === 0) {
            await query(
              `INSERT INTO public.master_budget
               (gl_code, description, "${monthCol}", ytd, budget_ytd, variance, total_budget)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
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
          }
          budgetUpdated++;
        }
      }

      // 3. Sync cashbook_allocations idempotently over the synced date span
      if (staged.cashbookRows.length > 0) {
        const sortedDates = staged.cashbookRows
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

        for (const row of staged.cashbookRows) {
          await query(
            `INSERT INTO public.cashbook_allocations
             (transaction_date, transaction_text, amount, transaction_type, allocation_raw, gl_code, supplier_code, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
            [
              row.transaction_date,
              row.transaction_text,
              row.amount,
              row.transaction_type || (row.amount < 0 ? "Payment" : "Receipt"),
              row.allocation_raw || null,
              row.gl_code || null,
              row.supplier_code || null,
            ]
          );
          cashbookInserted++;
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
      const existingLog = state.weconnectu_report_logs.find((r) => r.key === monthCol);
      if (existingLog) {
        existingLog.report_url = finalReportUrl;
      } else {
        state.weconnectu_report_logs.unshift({
          key: monthCol,
          label: finalPeriod.monthLabel,
          report_url: finalReportUrl,
        });
      }

      for (const row of staged.budgetRows) {
        const existing = state.master_budget.find((b) => b.gl_code === row.gl_code);
        if (existing) {
          existing.description = row.description || existing.description;
          existing[monthCol] = row.month_actual;
          existing.ytd = row.ytd;
          existing.budget_ytd = row.budget_ytd;
          existing.variance = row.variance;
          if (row.total_budget > 0) existing.total_budget = row.total_budget;
        } else {
          state.master_budget.push({
            id: state.nextIds.master_budget++,
            gl_code: row.gl_code,
            description: row.description,
            [monthCol]: row.month_actual,
            ytd: row.ytd,
            budget_ytd: row.budget_ytd,
            variance: row.variance,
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
