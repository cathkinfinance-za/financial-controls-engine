import "dotenv/config";
import nodemailer from "nodemailer";
import { hasDatabase, query, formatZAR } from "../db.js";

async function main() {
  if (!hasDatabase()) {
    throw new Error("DATABASE_URL secret is not configured.");
  }

  const senderEmail = (process.env.SENDER_EMAIL || "").trim();
  const senderPassword = (process.env.SENDER_PASSWORD || "").trim();
  const smtpServer = (process.env.SMTP_SERVER || "smtp.gmail.com").trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);

  if (!senderEmail || !senderPassword) {
    throw new Error("SENDER_EMAIL and SENDER_PASSWORD secrets are required for SMTP dispatch.");
  }

  const pendingPos = await query(
    `SELECT *
     FROM po_log_with_status
     WHERE submission_status IN ('Submitted', 'Pending Finance Review', 'Pending Chair Approval', 'Pending Board Approval', 'Finance Approved')
       AND (dispatched_email_log IS NULL OR TRIM(dispatched_email_log) = '')
     ORDER BY created_at ASC`
  );

  if (pendingPos.length === 0) {
    console.log("No pending purchase orders waiting for email dispatch.");
    return;
  }

  const approvers = await query(
    `SELECT id, email, role, approval_permission, "Name", "Surname"
     FROM approvers
     WHERE email IS NOT NULL AND TRIM(email) <> ''`
  );

  const transporter = nodemailer.createTransport({
    host: smtpServer,
    port: smtpPort,
    secure: smtpPort === 465,
    auth: { user: senderEmail, pass: senderPassword },
  });

  let dispatchedCount = 0;

  for (const po of pendingPos) {
    const isFinanceStage =
      po.submission_status === "Submitted" || po.submission_status === "Pending Finance Review";

    const targetApprovers = approvers.filter((a) => {
      const perm = (a.approval_permission || "").toLowerCase();
      const role = (a.role || "").toLowerCase();
      if (isFinanceStage) {
        return perm.includes("finance") || role.includes("finance");
      }
      return perm.includes("board") || perm.includes("chair") || role.includes("chair") || role.includes("board");
    });

    const recipients = [...new Set(targetApprovers.map((a) => a.email.trim()))];
    if (recipients.length === 0) {
      console.warn(`Skipping ${po.po_number}: no matching approver email addresses found.`);
      continue;
    }

    const subject = `[Approval Required] ${po.po_number} - ${po.description || "Purchase Order"} (R ${formatZAR(po.estimated_cost)})`;
    const html = `
      <div style="font-family: Arial, sans-serif; color: #0f172a; line-height: 1.5;">
        <h2 style="margin-bottom: 8px;">Cathkin Estates Purchase Order Approval Request</h2>
        <p><strong>PO Number:</strong> ${po.po_number}</p>
        <p><strong>Description:</strong> ${po.description || "-"}</p>
        <p><strong>Estimated Cost:</strong> R ${formatZAR(po.estimated_cost)}</p>
        <p><strong>Recommended Vendor:</strong> ${po.recommended_vendor || "-"}</p>
        <p><strong>GL Code:</strong> ${po.gl_code || "-"}</p>
        <p><strong>Authority Tier:</strong> ${po.matrix_category || "-"}</p>
        <p><strong>Status:</strong> ${po.submission_status}</p>
        <p><strong>Justification:</strong> ${po.justification_notes || "-"}</p>
        <hr style="border:none; border-top:1px solid #e2e8f0; margin:16px 0;" />
        <p style="font-size:13px; color:#475569;">
          Please reply to this email with <strong>APPROVED</strong> or <strong>REJECTED</strong> (including the PO number <strong>${po.po_number}</strong> in the subject or body).
        </p>
      </div>
    `;

    await transporter.sendMail({
      from: senderEmail,
      to: recipients.join(", "),
      subject,
      html,
    });

    const logNote = `Dispatched ${isFinanceStage ? "Finance Review" : "Approval"} email to ${recipients.join(", ")} at ${new Date().toISOString()}`;
    await query(
      `UPDATE public.po_log
       SET dispatched_email_log = $2,
           chair_requested_at = CASE WHEN $3 THEN NOW() ELSE chair_requested_at END
       WHERE id = $1`,
      [po.id, logNote, !isFinanceStage]
    );

    await query(
      `INSERT INTO public.workflow_control_log (po_number, action_type, actor_email, system_notes, timestamp)
       VALUES ($1, $2, $3, $4, NOW())`,
      [po.po_number, "Email Dispatch", senderEmail, logNote]
    );

    dispatchedCount++;
    console.log(`Dispatched approval email for ${po.po_number} to ${recipients.join(", ")}`);
  }

  try {
    await query(
      `INSERT INTO public.automation_logs (timestamp, process_name, message)
       VALUES (NOW(), $1, $2)`,
      ["send_approvals", `Processed ${pendingPos.length} pending PO(s), dispatched ${dispatchedCount} email(s)`]
    );
  } catch (err) {
    console.warn("automation_logs insert skipped:", err.message);
  }
}

main().catch((err) => {
  console.error("send_approvals failed:", err.message);
  process.exit(1);
});
