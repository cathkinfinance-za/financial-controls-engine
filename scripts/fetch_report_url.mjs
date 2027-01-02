import "dotenv/config";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { hasDatabase, query } from "../db.js";
import { extractReportLinksFromEmail } from "../services/report_parser.js";

async function main() {
  if (!hasDatabase()) {
    throw new Error("DATABASE_URL secret is not configured.");
  }

  const user = (process.env.SENDER_EMAIL || "").trim();
  const pass = (process.env.SENDER_PASSWORD || "").trim();
  const host = (process.env.IMAP_SERVER || "imap.gmail.com").trim();

  if (!user || !pass) {
    throw new Error("SENDER_EMAIL and SENDER_PASSWORD secrets are required for IMAP email lookup.");
  }

  const client = new ImapFlow({
    host,
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  console.log(`Connecting to IMAP server ${host} as ${user}...`);
  await client.connect();

  let lock;
  let found = null;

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
        const startSeq = Math.max(1, total - 29);
        const recent = [];
        for await (const msg of client.fetch(`${startSeq}:*`, { uid: true })) {
          recent.push(msg.uid);
        }
        uids = recent;
      }
    }

    const candidates = [...(uids || [])].sort((a, b) => b - a).slice(0, 20);
    console.log(`Inspecting ${candidates.length} candidate email(s)...`);

    for (const uid of candidates) {
      const msg = await client.fetchOne(String(uid), { source: true, envelope: true }, { uid: true });
      if (!msg?.source) continue;

      const parsed = await simpleParser(msg.source);
      const subject = parsed.subject || msg.envelope?.subject || "";
      const html = typeof parsed.html === "string" ? parsed.html : "";
      const text = parsed.text || "";

      const extracted = extractReportLinksFromEmail({ html, text, subject });
      if (extracted.communityReportUrl && extracted.period) {
        found = {
          subject,
          date: parsed.date ? parsed.date.toISOString() : "",
          url: extracted.communityReportUrl,
          period: extracted.period,
        };
        break;
      }
    }
  } finally {
    if (lock) lock.release();
    await client.logout().catch(() => {});
  }

  if (!found) {
    throw new Error("No email containing a WeConnectU Community Report URL was found in INBOX.");
  }

  console.log(`Found report for ${found.period.monthLabel} (${found.period.reportMonthDate}): ${found.url}`);

  await query(
    `DELETE FROM public.weconnectu_report_logs
     WHERE report_url = $1 AND report_month <> $2`,
    [found.url, found.period.reportMonthDate]
  );

  const updated = await query(
    `UPDATE public.weconnectu_report_logs
     SET report_url = $2
     WHERE report_month = $1
     RETURNING report_month`,
    [found.period.reportMonthDate, found.url]
  );

  if (updated.length === 0) {
    await query(
      `INSERT INTO public.weconnectu_report_logs (report_month, report_url)
       VALUES ($1, $2)`,
      [found.period.reportMonthDate, found.url]
    );
  }

  try {
    await query(
      `INSERT INTO public.automation_logs (timestamp, process_name, message)
       VALUES (NOW(), $1, $2)`,
      [
        "fetch_report_url",
        `Logged ${found.period.monthLabel} Community Report URL from email "${found.subject}"`,
      ]
    );
  } catch (err) {
    console.warn("automation_logs insert skipped:", err.message);
  }

  console.log("Successfully updated weconnectu_report_logs.");
}

main().catch((err) => {
  console.error("fetch_report_url failed:", err.message);
  process.exit(1);
});
