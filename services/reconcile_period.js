import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { hasDatabase, query } from "../db.js";
import { extractReportLinksFromEmail } from "./report_parser.js";

const MARKER_NAME = "reconcile_dec_2026_to_nov_2026_v4";
const DEFAULT_REPORT_URL = "https://app.weconnectu.co.za";

function isDec2026(rawDate) {
  const dt = new Date(rawDate);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === 2026 && dt.getUTCMonth() === 11;
}

function isNov2026(rawDate) {
  const dt = new Date(rawDate);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === 2026 && dt.getUTCMonth() === 10;
}

function isUsableReportUrl(url) {
  const s = String(url || "").trim();
  if (!s) return false;
  if (/airtable\.com/i.test(s)) return false;
  return /^https?:\/\//i.test(s);
}

async function tryPullLatestFromImap() {
  const user = (process.env.SENDER_EMAIL || "").trim();
  const pass = (process.env.SENDER_PASSWORD || "").trim();
  const host = (process.env.IMAP_SERVER || "imap.gmail.com").trim();
  if (!user || !pass) return null;

  const client = new ImapFlow({
    host,
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();
  let lock;
  try {
    lock = await client.getMailboxLock("INBOX");
    let uids = await client.search({
      or: [
        { subject: "Community Report" },
        { text: "Community Report for Cathkin" },
        { text: "weconnectu" },
      ],
    });

    if (!uids || uids.length === 0) {
      const status = await client.status("INBOX", { messages: true });
      const total = status.messages || 0;
      if (total > 0) {
        const startSeq = Math.max(1, total - 24);
        const recent = [];
        for await (const msg of client.fetch(`${startSeq}:*`, { uid: true })) {
          recent.push(msg.uid);
        }
        uids = recent;
      }
    }

    const candidates = [...(uids || [])].sort((a, b) => b - a).slice(0, 15);
    for (const uid of candidates) {
      const msg = await client.fetchOne(String(uid), { source: true, envelope: true }, { uid: true });
      if (!msg?.source) continue;
      const parsed = await simpleParser(msg.source);
      const subject = parsed.subject || msg.envelope?.subject || "";
      const html = typeof parsed.html === "string" ? parsed.html : "";
      const text = parsed.text || "";
      const extracted = extractReportLinksFromEmail({ html, text, subject });
      if (extracted.communityReportUrl && isUsableReportUrl(extracted.communityReportUrl) && extracted.period) {
        return {
          url: extracted.communityReportUrl,
          period: extracted.period,
        };
      }
    }
    return null;
  } finally {
    if (lock) lock.release();
    await client.logout().catch(() => {});
  }
}

async function runDecToNovReconciliation() {
  if (!hasDatabase()) return { status: "skipped-no-db" };

  try {
    const existingMarker = await query(
      `SELECT id FROM public.automation_logs WHERE process_name = $1 LIMIT 1`,
      [MARKER_NAME]
    );
    if (existingMarker.length > 0) {
      return { status: "already-reconciled" };
    }
  } catch (err) {
    console.warn("[Period Reconciliation] automation_logs check skipped:", err.message);
  }

  let movedReportUrl = null;
  let deletedDecLogs = 0;
  let replacedAirtable = 0;
  let pulledFromImap = false;
  let movedBudgetCol = false;

  // Attempt IMAP pull first if credentials are configured in the server environment
  let emailFound = null;
  try {
    emailFound = await tryPullLatestFromImap();
    if (emailFound?.url) pulledFromImap = true;
  } catch (imapErr) {
    console.warn("[Period Reconciliation] IMAP pull skipped:", imapErr.message);
  }

  // 1. Inspect weconnectu_report_logs using exact Date parsing matching getAllowedMonths()
  const allLogs = await query(
    `SELECT report_month, report_url
     FROM public.weconnectu_report_logs
     WHERE report_month IS NOT NULL`
  );

  const decLogs = allLogs.filter((r) => isDec2026(r.report_month));
  const novLogs = allLogs.filter((r) => isNov2026(r.report_month));

  const usableDecUrl =
    decLogs.map((r) => r.report_url).find((u) => isUsableReportUrl(u))?.trim() || null;

  // Delete December 2026 row(s) FIRST so unique constraints cannot fail
  for (const row of decLogs) {
    const delRes = await query(
      `DELETE FROM public.weconnectu_report_logs WHERE report_month = $1 RETURNING report_month`,
      [row.report_month]
    );
    deletedDecLogs += delRes.length;
  }

  // Replace any Airtable URL on remaining rows with a non-null fallback (never NULL due to NOT NULL constraint)
  for (const row of allLogs) {
    if (isDec2026(row.report_month)) continue;
    if (row.report_url && /airtable\.com/i.test(String(row.report_url))) {
      await query(
        `UPDATE public.weconnectu_report_logs SET report_url = $1 WHERE report_month = $2`,
        [DEFAULT_REPORT_URL, row.report_month]
      );
      replacedAirtable++;
    }
  }

  const existingNovUrl =
    novLogs.map((r) => r.report_url).find((u) => isUsableReportUrl(u))?.trim() || null;
  const imapNovUrl =
    emailFound?.url && emailFound?.period?.reportMonthDate === "2026-11-01" ? emailFound.url : null;
  const targetUrl = imapNovUrl || existingNovUrl || usableDecUrl || DEFAULT_REPORT_URL;

  if (novLogs.length > 0) {
    if (!existingNovUrl || imapNovUrl) {
      await query(
        `UPDATE public.weconnectu_report_logs SET report_url = $1 WHERE report_month = $2`,
        [targetUrl, novLogs[0].report_month]
      );
      movedReportUrl = targetUrl;
    }
  } else if (decLogs.length > 0 || imapNovUrl) {
    await query(
      `INSERT INTO public.weconnectu_report_logs (report_month, report_url) VALUES ($1, $2)`,
      ["2026-11-01", targetUrl]
    );
    movedReportUrl = targetUrl;
  }

  // Also log any other period pulled from IMAP if different from Nov 2026
  if (emailFound?.url && emailFound?.period?.reportMonthDate && emailFound.period.reportMonthDate !== "2026-11-01") {
    await query(
      `DELETE FROM public.weconnectu_report_logs WHERE report_url = $1 AND report_month <> $2`,
      [emailFound.url, emailFound.period.reportMonthDate]
    );
    const upd = await query(
      `UPDATE public.weconnectu_report_logs
       SET report_url = $2
       WHERE report_month = $1
       RETURNING report_month`,
      [emailFound.period.reportMonthDate, emailFound.url]
    );
    if (upd.length === 0) {
      await query(
        `INSERT INTO public.weconnectu_report_logs (report_month, report_url) VALUES ($1, $2)`,
        [emailFound.period.reportMonthDate, emailFound.url]
      );
    }
  }

  // 2. Migrate any dec_2026 budget column data into nov_2026 if nov_2026 is empty/missing
  try {
    const budgetCols = await query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'master_budget'
         AND column_name IN ('dec_2026', 'nov_2026')`
    );
    const hasDecCol = budgetCols.some((c) => c.column_name === "dec_2026");
    const hasNovCol = budgetCols.some((c) => c.column_name === "nov_2026");

    if (hasDecCol) {
      const decSumRows = await query(
        `SELECT COALESCE(SUM(ABS(COALESCE(dec_2026, 0))), 0) AS dec_sum
         FROM public.master_budget`
      );
      const decSum = Number(decSumRows[0]?.dec_sum || 0);
      if (decSum > 0) {
        await query(
          `ALTER TABLE public.master_budget ADD COLUMN IF NOT EXISTS "nov_2026" numeric DEFAULT 0`
        );
        let novSum = 0;
        if (hasNovCol) {
          const novSumRows = await query(
            `SELECT COALESCE(SUM(ABS(COALESCE(nov_2026, 0))), 0) AS nov_sum
             FROM public.master_budget`
          );
          novSum = Number(novSumRows[0]?.nov_sum || 0);
        }
        if (novSum === 0) {
          await query(
            `UPDATE public.master_budget
             SET nov_2026 = COALESCE(dec_2026, 0),
                 dec_2026 = 0`
          );
          movedBudgetCol = true;
        }
      }
    }
  } catch (err) {
    console.warn("[Period Reconciliation] master_budget migration skipped:", err.message);
  }

  await query(
    `DELETE FROM public.expenditure_ai_cache WHERE month_code IN ('dec_2026', 'nov_2026')`
  ).catch(() => {});

  const summary = `Reconciled Dec->Nov 2026 (removedDec=${deletedDecLogs}, replacedAirtable=${replacedAirtable}, pulledFromImap=${pulledFromImap}, movedUrl=${Boolean(
    movedReportUrl
  )}, movedBudgetCol=${movedBudgetCol})`;

  try {
    await query(
      `INSERT INTO public.automation_logs (timestamp, process_name, message)
       VALUES (NOW(), $1, $2)`,
      [MARKER_NAME, summary]
    );
  } catch (err) {
    console.warn("[Period Reconciliation] Could not write automation_logs:", err.message);
  }

  console.log(`[Period Reconciliation] ${summary}`);
  return {
    status: "reconciled",
    deletedDecLogs,
    replacedAirtable,
    pulledFromImap,
    movedReportUrl: Boolean(movedReportUrl),
    movedBudgetCol,
  };
}

let reconcilePromise = null;

export function ensureDecToNovReconciled() {
  if (!reconcilePromise) {
    reconcilePromise = runDecToNovReconciliation().catch((err) => {
      console.error("[Period Reconciliation Error]", err);
      reconcilePromise = null;
      return { status: "error", error: err.message };
    });
  }
  return reconcilePromise;
}
