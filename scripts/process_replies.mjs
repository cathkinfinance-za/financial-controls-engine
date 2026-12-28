import "dotenv/config";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { GoogleGenAI } from "@google/genai";
import { hasDatabase, query } from "../db.js";

function parseCliPoId() {
  const idx = process.argv.indexOf("--po-id");
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1].trim();
  return (process.env.TARGET_PO_ID || "").trim();
}

async function classifyReplyIntent(text, subject) {
  const combined = `${subject}\n${text}`.trim();
  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (apiKey) {
    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { "User-Agent": "aistudio-build" } },
      });
      const interaction = await ai.interactions.create({
        model: "gemini-helium",
        store: false,
        input: `Classify this Purchase Order approval email reply as "APPROVED", "REJECTED", or "UNCLEAR", and summarize any conditions or notes in 1 sentence.\n\nSUBJECT: ${subject}\nBODY:\n${text.slice(0, 4000)}`,
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: {
            type: "object",
            properties: {
              decision: { type: "string" },
              notes: { type: "string" },
            },
            required: ["decision"],
          },
        },
      });
      const parsed = JSON.parse(interaction.output_text || "{}");
      const decision = String(parsed.decision || "").toUpperCase();
      if (decision === "APPROVED" || decision === "REJECTED") {
        return { decision, notes: parsed.notes || "" };
      }
    } catch (err) {
      console.warn("Gemini reply classification fallback:", err.message);
    }
  }

  if (/\b(approved|approve|lgtm|confirmed|agreed)\b/i.test(combined) && !/\bnot approved\b/i.test(combined)) {
    return { decision: "APPROVED", notes: text.slice(0, 300).trim() };
  }
  if (/\b(rejected|reject|declined|decline|denied|not approved)\b/i.test(combined)) {
    return { decision: "REJECTED", notes: text.slice(0, 300).trim() };
  }
  return { decision: "UNCLEAR", notes: "" };
}

async function main() {
  if (!hasDatabase()) {
    throw new Error("DATABASE_URL secret is not configured.");
  }

  const user = (process.env.SENDER_EMAIL || "").trim();
  const pass = (process.env.SENDER_PASSWORD || "").trim();
  const host = (process.env.IMAP_SERVER || "imap.gmail.com").trim();
  const targetPoId = parseCliPoId();

  if (!user || !pass) {
    throw new Error("SENDER_EMAIL and SENDER_PASSWORD secrets are required for IMAP reply processing.");
  }

  const approvers = await query(
    `SELECT id, email, role, approval_permission FROM approvers WHERE email IS NOT NULL`
  );
  const approverByEmail = new Map(
    approvers.map((a) => [String(a.email).trim().toLowerCase(), a])
  );

  const client = new ImapFlow({
    host,
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();
  let lock;
  let processed = 0;

  try {
    lock = await client.getMailboxLock("INBOX");
    const searchQuery = targetPoId ? { text: targetPoId } : { text: "PO-" };
    const uids = (await client.search(searchQuery)) || [];
    const recentUids = [...uids].sort((a, b) => b - a).slice(0, 25);

    for (const uid of recentUids) {
      const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!msg?.source) continue;

      const parsed = await simpleParser(msg.source);
      const fromAddr = (parsed.from?.value?.[0]?.address || "").trim().toLowerCase();
      if (!fromAddr || fromAddr === user.toLowerCase()) continue;

      const approver = approverByEmail.get(fromAddr);
      if (!approver) continue;

      const subject = parsed.subject || "";
      const bodyText = parsed.text || "";
      const poMatch = `${subject}\n${bodyText}`.match(/\b(PO-\d{4}-\d+|\bPO-[A-Z0-9-]+)\b/i);
      const poNumber = targetPoId || (poMatch ? poMatch[1].toUpperCase() : null);
      if (!poNumber) continue;

      const poRows = await query(
        `SELECT id, po_number, submission_status FROM public.po_log WHERE UPPER(po_number) = UPPER($1) LIMIT 1`,
        [poNumber]
      );
      const po = poRows[0];
      if (!po || po.submission_status === "Approved" || po.submission_status === "Rejected") {
        continue;
      }

      const { decision, notes } = await classifyReplyIntent(bodyText, subject);
      if (decision === "UNCLEAR") continue;

      const newStatus = decision === "APPROVED" ? "Approved" : "Rejected";
      await query(
        `UPDATE public.po_log
         SET submission_status = $2,
             actioned_by = $3,
             actioned_date = CURRENT_DATE,
             approval_notes = $4
         WHERE id = $1`,
        [po.id, newStatus, fromAddr, notes || `${decision} via email reply`]
      );

      await query(
        `INSERT INTO public.workflow_control_log (po_number, action_type, actor_email, system_notes, timestamp)
         VALUES ($1, $2, $3, $4, NOW())`,
        [po.po_number, `Email Reply ${newStatus}`, fromAddr, notes || `Processed from reply "${subject}"`]
      );

      processed++;
      console.log(`Updated ${po.po_number} -> ${newStatus} from ${fromAddr}`);
    }
  } finally {
    if (lock) lock.release();
    await client.logout().catch(() => {});
  }

  try {
    await query(
      `INSERT INTO public.automation_logs (timestamp, process_name, message)
       VALUES (NOW(), $1, $2)`,
      ["process_replies", `Processed ${processed} approval reply email(s)${targetPoId ? ` for ${targetPoId}` : ""}`]
    );
  } catch (err) {
    console.warn("automation_logs insert skipped:", err.message);
  }
}

main().catch((err) => {
  console.error("process_replies failed:", err.message);
  process.exit(1);
});
