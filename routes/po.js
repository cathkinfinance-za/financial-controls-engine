import { Router } from "express";
import multer from "multer";
import { GoogleGenAI } from "@google/genai";
import {
  state,
  hasDatabase,
  query,
  getBudgetSummary,
  getApplicableApprovalRule,
  formatDateInput,
} from "../db.js";

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });
const uploadedFilesStore = new Map();

router.get("/api/budget-details", async (req, res) => {
  try {
    const glCode = req.query.gl_code;
    res.json(await getBudgetSummary(glCode));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get("/api/approval-matrix", async (req, res) => {
  try {
    if (hasDatabase()) {
      const rows = await query("SELECT * FROM approval_matrix ORDER BY min_value ASC");
      return res.json(rows);
    }
    const rows = [...state.approval_matrix].sort(
      (a, b) => Number(a.min_value ?? 0) - Number(b.min_value ?? 0)
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/api/uploaded-file/:id", (req, res) => {
  const entry = uploadedFilesStore.get(req.params.id);
  if (!entry) return res.status(404).send("File not found");
  res.setHeader("Content-Type", entry.mimetype || "application/octet-stream");
  res.setHeader("Content-Disposition", `inline; filename="${entry.originalname}"`);
  res.send(entry.buffer);
});

async function uploadFileToBlobOrMemory(file, folder) {
  const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
  const token = process.env.PUBLIC_BLOB_READ_WRITE_TOKEN;
  if (token) {
    try {
      const resp = await fetch(`https://blob.vercel-storage.com/${folder}/${safeName}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          "x-access": "public",
          "x-add-random-suffix": "1",
        },
        body: file.buffer,
      });
      if (resp.ok) {
        const json = await resp.json();
        if (json?.url) return json.url;
      }
    } catch (err) {
      console.error("Blob upload failed, falling back to local memory URL:", err);
    }
  }
  const id = `${folder}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${safeName}`;
  uploadedFilesStore.set(id, file);
  return `/api/uploaded-file/${id}`;
}

async function triggerGithubWorkflow() {
  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) return;
  try {
    await fetch("https://api.github.com/repos/cathkinfinance-za/financial-controls-engine/dispatches", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: "application/vnd.github.v3+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ event_type: "trigger-po-email" }),
    });
  } catch (err) {
    console.error("Error triggering GitHub workflow:", err);
  }
}

async function analyzePoWithGemini(filesPayloads, formData, financialData) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return "GEMINI_API_KEY is missing. Configure it in AI Studio Secrets to enable AI evaluation.";
  }

  let promptRow = null;
  if (hasDatabase()) {
    try {
      const rows = await query(
        `SELECT prompt_template, selected_model, is_active
         FROM system_prompts
         WHERE LOWER(process) = LOWER('Quote evaluation')`
      );
      promptRow = rows[0] || null;
    } catch (err) {
      console.error("DB error fetching Quote evaluation prompt:", err);
    }
  } else {
    promptRow = state.system_prompts.find(
      (p) => p.process.toLowerCase() === "quote evaluation"
    );
  }

  if (promptRow && promptRow.is_active === false) {
    return "AI Quote Evaluation is currently inactive in system prompts.";
  }

  const template =
    promptRow?.prompt_template ||
    "Evaluate PO {po_num} ({desc_val}) for R{cost} under GL {gl_code_val}. Vendor: {user_recommended_vendor}. COI: {coi_details}. Justification: {user_justification}.";
  const modelName = promptRow?.selected_model || "gemini-2.5-flash";

  const fin = financialData || (formData.gl_code ? await getBudgetSummary(formData.gl_code) : {});
  const coiStatus = formData.conflict_of_interest || "No";
  const coiDetails = (formData.conflict_details || "").trim();
  const formattedCoi =
    coiStatus === "Yes"
      ? `Yes — ${coiDetails || "No details provided"}`
      : "No (None declared)";

  const promptText = template
    .replaceAll("{po_num}", formData.po_number || "N/A")
    .replaceAll("{desc_val}", formData.description || "N/A")
    .replaceAll("{expense_type}", formData.expense_type || "N/A")
    .replaceAll("{gl_code_val}", formData.gl_code || "N/A")
    .replaceAll("{cost}", String(Number(formData.estimated_cost || 0).toFixed(2)))
    .replaceAll("{total_annual_budget}", String(fin.total_annual_budget || 0))
    .replaceAll("{ytd_actual}", String(fin.ytd_actual || 0))
    .replaceAll("{budget_ytd}", String(fin.budget_ytd || 0))
    .replaceAll(
      "{remaining_budget}",
      String(Number(fin.variance || 0) - Number(formData.estimated_cost || 0))
    )
    .replaceAll("{user_recommended_vendor}", formData.recommended_vendor || "N/A")
    .replaceAll("{coi_status}", coiStatus)
    .replaceAll("{coi_details}", formattedCoi)
    .replaceAll("{user_justification}", formData.justification_notes || "N/A")
    .replaceAll("{approval_requirement}", formData.approval_requirement || "")
    .replaceAll("{system_status}", formData.system_status || "");

  try {
    const ai = new GoogleGenAI({ apiKey });
    const parts = [];
    for (const f of filesPayloads || []) {
      parts.push({
        inlineData: {
          mimeType: f.mimetype || "application/pdf",
          data: f.buffer.toString("base64"),
        },
      });
    }
    parts.push({ text: promptText });

    const response = await ai.models.generateContent({
      model: modelName,
      contents: [{ role: "user", parts }],
    });
    return (response.text || "").trim() || "No analysis generated.";
  } catch (err) {
    return `AI Analysis failed: ${err.message}`;
  }
}

async function renderPoForm(req, res, message = null) {
  let gl_records = [];
  let saved_pos = [];
  let selected_po = null;
  let financial_summary = null;
  const audit_logs = { board: [], finance: [], other: [] };

  const selectedPoNum = req.query.po_number || req.body?.po_number || null;

  if (hasDatabase()) {
    gl_records = await query("SELECT gl_code, description FROM master_budget ORDER BY gl_code ASC");
    saved_pos = await query("SELECT po_number, description FROM po_log ORDER BY created_at DESC");

    if (selectedPoNum) {
      const poRows = await query(
        "SELECT * FROM po_log_with_status WHERE po_number = $1",
        [selectedPoNum]
      );
      selected_po = poRows[0] || null;
      if (selected_po) {
        selected_po.po_date = formatDateInput(selected_po.po_date || selected_po.date);
        selected_po.actioned_date = formatDateInput(selected_po.actioned_date);
        selected_po.quote_urls = String(selected_po.quote_filepath || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        selected_po.supporting_docs_urls = String(selected_po.supporting_docs_filepath || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

        try {
          const targetPo = String(selected_po.po_number || "").trim();
          const rawAuditLogs = await query(
            `SELECT
              l.timestamp AS action_timestamp,
              l.actor_email,
              l.action_type,
              l.system_notes AS notes,
              a.approval_permission,
              NULLIF(TRIM(CONCAT_WS(' ', a."Name", a."Surname")), '') AS full_name
            FROM workflow_control_log l
            LEFT JOIN approvers a ON LOWER(TRIM(l.actor_email)) = LOWER(TRIM(a.email))
            WHERE TRIM(l.po_number) ILIKE TRIM($1)
            ORDER BY l.timestamp ASC`,
            [targetPo]
          );
          for (const l of rawAuditLogs) {
            const perm = l.approval_permission || "";
            if (perm.includes("Approval Authority") || perm.includes("Chair")) {
              audit_logs.board.push(l);
            } else if (perm.includes("Finance Review")) {
              audit_logs.finance.push(l);
            } else {
              audit_logs.other.push(l);
            }
          }
        } catch (err) {
          console.error("Audit log fetch error:", err);
        }

        if (selected_po.gl_code) {
          financial_summary = await getBudgetSummary(selected_po.gl_code);
        }
      }
    }
  } else {
    gl_records = [...state.master_budget]
      .sort((a, b) => a.gl_code.localeCompare(b.gl_code))
      .map((b) => ({ gl_code: b.gl_code, description: b.description }));
    saved_pos = [...state.po_log]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map((p) => ({ po_number: p.po_number, description: p.description }));

    if (selectedPoNum) {
      const found = state.po_log.find((p) => p.po_number === selectedPoNum);
      if (found) {
        const rule = await getApplicableApprovalRule(
          found.expense_type,
          found.is_budgeted,
          found.estimated_cost
        );
        selected_po = {
          ...found,
          approval_requirement: found.approval_requirement || (rule ? rule.matrix_category : ""),
          quote_urls: (found.quote_filepath || "").split(",").map((s) => s.trim()).filter(Boolean),
          supporting_docs_urls: (found.supporting_docs_filepath || "").split(",").map((s) => s.trim()).filter(Boolean),
        };
        if (found.gl_code) financial_summary = await getBudgetSummary(found.gl_code);
      }
    }
  }

  res.render("po_form", {
    gl_records,
    saved_pos,
    selected_po,
    financial_summary,
    audit_logs,
    message,
  });
}

router.get(["/po_form", "/simple"], async (req, res, next) => {
  try {
    await renderPoForm(req, res, null);
  } catch (err) {
    next(err);
  }
});

const poUpload = upload.fields([
  { name: "attach_quotes", maxCount: 20 },
  { name: "quote_attachment", maxCount: 20 },
  { name: "attach_supporting_docs", maxCount: 20 },
]);

router.post(["/po_form", "/simple"], poUpload, async (req, res, next) => {
  try {
    const originalPo = (req.body.original_po_number || "").trim();
    const newPo = (req.body.po_number || "").trim();
    const description = (req.body.description || "").trim();
    const poDate = req.body.po_date || null;
    const isBudgeted = req.body.is_budgeted || null;
    const glCode = (req.body.gl_code || "").trim() || null;
    const expenseType = req.body.expense_type || null;
    const recommendedVendor = (req.body.recommended_vendor || "").trim();
    const conflictOfInterest = (req.body.conflict_of_interest || "").trim();
    const conflictDetails = (req.body.conflict_details || "").trim();
    const justificationNotes = (req.body.justification_notes || "").trim();
    const submissionStatus = req.body.submission_status || null;
    const actionedDate = req.body.actioned_date || null;
    const actionedBy = (req.body.actioned_by || "").trim();
    const approvalNotes = (req.body.approval_notes || "").trim();
    let aiSummary = (req.body.ai_recommendation_summary || "").trim();
    const systemStatus = (req.body.system_status || "").trim();
    const clearAiFlag = req.body.clear_ai_flag || "0";

    if (clearAiFlag === "1") aiSummary = null;

    const estimatedCost = Number.parseFloat(req.body.estimated_cost || "0") || 0;
    const deletedFiles = (req.body.deleted_files || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    let existingQuoteStr = (req.body.existing_quote_filepath || "").trim();
    let existingSuppStr = (req.body.existing_supporting_docs_filepath || "").trim();

    if (hasDatabase() && (originalPo || newPo)) {
      const target = originalPo || newPo;
      if (!existingQuoteStr) {
        const rows = await query("SELECT quote_filepath FROM po_log WHERE po_number = $1", [target]);
        if (rows[0]?.quote_filepath) existingQuoteStr = rows[0].quote_filepath;
      }
      if (!existingSuppStr) {
        try {
          const rows = await query("SELECT supporting_docs_filepath FROM po_log WHERE po_number = $1", [target]);
          if (rows[0]?.supporting_docs_filepath) existingSuppStr = rows[0].supporting_docs_filepath;
        } catch {
          // Column may not exist in older schemas
        }
      }
    }

    const existingQuotes = existingQuoteStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((u) => !deletedFiles.some((df) => u.includes(df)));

    const existingSupp = existingSuppStr
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((u) => !deletedFiles.some((df) => u.includes(df)));

    const geminiPayloads = [];
    const quoteFiles = [
      ...(req.files?.attach_quotes || []),
      ...(req.files?.quote_attachment || []),
    ];
    for (const file of quoteFiles) {
      if (file?.originalname) {
        existingQuotes.push(await uploadFileToBlobOrMemory(file, "quotes"));
        geminiPayloads.push(file);
      }
    }

    for (const file of req.files?.attach_supporting_docs || []) {
      if (file?.originalname) {
        existingSupp.push(await uploadFileToBlobOrMemory(file, "supporting_docs"));
        geminiPayloads.push(file);
      }
    }

    const combinedQuotePath = existingQuotes.length ? existingQuotes.join(",") : null;
    const combinedSuppPath = existingSupp.length ? existingSupp.join(",") : null;
    const quotesProvided = existingQuotes.length;

    if (submissionStatus === "Run AI Analysis") {
      if (!geminiPayloads.length && (combinedQuotePath || combinedSuppPath)) {
        for (const str of [combinedQuotePath, combinedSuppPath]) {
          if (!str) continue;
          for (const url of str.split(",").map((u) => u.trim()).filter(Boolean)) {
            if (url.startsWith("http")) {
              try {
                const resp = await fetch(url);
                if (resp.ok) {
                  const arr = await resp.arrayBuffer();
                  geminiPayloads.push({
                    buffer: Buffer.from(arr),
                    mimetype: resp.headers.get("content-type") || "application/pdf",
                  });
                }
              } catch {
                // Skip unreachable files
              }
            }
          }
        }
      }
      if (geminiPayloads.length) {
        const financialData = glCode ? await getBudgetSummary(glCode) : {};
        aiSummary = await analyzePoWithGemini(geminiPayloads, req.body, financialData);
      }
    }

    if (newPo) {
      if (hasDatabase()) {
        let glCodeId = null;
        if (glCode) {
          const glRows = await query("SELECT id FROM master_budget WHERE gl_code = $1", [glCode]);
          glCodeId = glRows[0]?.id ?? null;
        }

        if (originalPo) {
          await query(
            `UPDATE po_log
             SET po_number = $1, description = $2, po_date = $3, is_budgeted = $4,
                 gl_code = $5, gl_code_id = $6, expense_type = $7, estimated_cost = $8,
                 recommended_vendor = $9, conflict_of_interest = $10, conflict_details = $11,
                 justification_notes = $12, submission_status = $13, system_status = $14,
                 quotes_provided = $15, actioned_date = $16, actioned_by = $17,
                 approval_notes = $18, ai_recommendation_summary = $19,
                 quote_filepath = $20, supporting_docs_filepath = $21,
                 chair_requested_at = CASE WHEN $22 IN ('Submit for Finance Review','Submit for Approval', 'Sent') THEN NOW() ELSE chair_requested_at END,
                 chair_escalated = CASE WHEN $23 IN ('Submit for Finance Review','Submit for Approval', 'Sent') THEN FALSE ELSE chair_escalated END
             WHERE po_number = $24`,
            [
              newPo, description, poDate, isBudgeted, glCode, glCodeId, expenseType,
              estimatedCost, recommendedVendor, conflictOfInterest, conflictDetails,
              justificationNotes, submissionStatus, systemStatus, quotesProvided,
              actionedDate, actionedBy, approvalNotes, aiSummary,
              combinedQuotePath, combinedSuppPath, submissionStatus, submissionStatus, originalPo,
            ]
          );
        } else {
          await query(
            `INSERT INTO po_log (
              po_number, description, po_date, is_budgeted, gl_code, gl_code_id,
              expense_type, estimated_cost, recommended_vendor,
              conflict_of_interest, conflict_details, justification_notes,
              submission_status, system_status, quotes_provided, actioned_date,
              actioned_by, approval_notes, ai_recommendation_summary, quote_filepath, supporting_docs_filepath
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
            ON CONFLICT (po_number) DO UPDATE SET
              description = EXCLUDED.description,
              po_date = EXCLUDED.po_date,
              is_budgeted = EXCLUDED.is_budgeted,
              gl_code = EXCLUDED.gl_code,
              gl_code_id = EXCLUDED.gl_code_id,
              expense_type = EXCLUDED.expense_type,
              estimated_cost = EXCLUDED.estimated_cost,
              recommended_vendor = EXCLUDED.recommended_vendor,
              conflict_of_interest = EXCLUDED.conflict_of_interest,
              conflict_details = EXCLUDED.conflict_details,
              justification_notes = EXCLUDED.justification_notes,
              submission_status = EXCLUDED.submission_status,
              system_status = EXCLUDED.system_status,
              quotes_provided = EXCLUDED.quotes_provided,
              actioned_date = EXCLUDED.actioned_date,
              actioned_by = EXCLUDED.actioned_by,
              approval_notes = EXCLUDED.approval_notes,
              ai_recommendation_summary = EXCLUDED.ai_recommendation_summary,
              quote_filepath = EXCLUDED.quote_filepath,
              supporting_docs_filepath = EXCLUDED.supporting_docs_filepath`,
            [
              newPo, description, poDate, isBudgeted, glCode, glCodeId, expenseType,
              estimatedCost, recommendedVendor, conflictOfInterest, conflictDetails,
              justificationNotes, submissionStatus, systemStatus, quotesProvided,
              actionedDate, actionedBy, approvalNotes, aiSummary,
              combinedQuotePath, combinedSuppPath,
            ]
          );
        }

        if (["Run AI Analysis", "Submit for Finance Review", "Submit for Approval", "Sent"].includes(submissionStatus)) {
          await triggerGithubWorkflow();
        }
      } else {
        const rule = await getApplicableApprovalRule(expenseType, isBudgeted, estimatedCost);
        let existing = state.po_log.find((p) => p.po_number === (originalPo || newPo));
        const fields = {
          po_number: newPo,
          description,
          po_date: poDate || "",
          is_budgeted: isBudgeted || "",
          gl_code: glCode,
          expense_type: expenseType || "",
          estimated_cost: estimatedCost,
          recommended_vendor: recommendedVendor,
          conflict_of_interest: conflictOfInterest,
          conflict_details: conflictDetails,
          justification_notes: justificationNotes,
          submission_status: submissionStatus || "Draft",
          system_status: systemStatus,
          quotes_provided: quotesProvided,
          actioned_date: actionedDate || "",
          actioned_by: actionedBy,
          approval_notes: approvalNotes,
          ai_recommendation_summary: aiSummary || "",
          quote_filepath: combinedQuotePath || "",
          supporting_docs_filepath: combinedSuppPath || "",
          approval_requirement: rule ? rule.matrix_category : "",
          calculated_approval_status: existing?.calculated_approval_status || "PENDING",
        };
        if (existing) Object.assign(existing, fields);
        else {
          state.po_log.push({
            id: state.nextIds.po_log++,
            ...fields,
            created_at: new Date().toISOString(),
          });
        }
      }
      return res.redirect(`/po_form?po_number=${encodeURIComponent(newPo)}`);
    }

    return await renderPoForm(req, res, "PO number is required.");
  } catch (err) {
    return await renderPoForm(req, res, `Error saving purchase order: ${err.message}`);
  }
});

router.all("/api/cron/check-escalations", async (req, res) => {
  if (!hasDatabase()) {
    return res.json({ status: "success", message: "Escalation check completed (in-memory stub)" });
  }
  try {
    const overdue = await query(
      `SELECT id, po_number, chair_requested_at
       FROM public.po_log
       WHERE submission_status IN ('Submit for Approval', 'Sent')
         AND chair_escalated = FALSE
         AND chair_requested_at <= NOW() - INTERVAL '6 hours'`
    );
    for (const po of overdue) {
      await triggerGithubWorkflow();
      await query("UPDATE public.po_log SET chair_escalated = TRUE WHERE id = $1", [po.id]);
      await query(
        "INSERT INTO public.workflow_control_log (po_number, system_notes, timestamp) VALUES ($1, $2, NOW())",
        [po.po_number, `Automated 6-Hour Escalation dispatched. Requested at: ${po.chair_requested_at}`]
      );
    }
    res.json({ status: "success", message: "Escalation check completed" });
  } catch (err) {
    res.status(500).json({ status: "error", message: err.message });
  }
});

router.get("/api/workflow-status", async (req, res) => {
  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) {
    return res.json({ status: "success", workflow_status: "completed", conclusion: "success" });
  }
  try {
    const resp = await fetch(
      "https://api.github.com/repos/cathkinfinance-za/financial-controls-engine/actions/workflows/process_replies.yml/runs?per_page=1",
      {
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: "application/vnd.github.v3+json",
        },
      }
    );
    if (resp.ok) {
      const data = await resp.json();
      const latest = data.workflow_runs?.[0];
      if (latest) {
        return res.json({
          status: "success",
          workflow_status: latest.status,
          conclusion: latest.conclusion,
        });
      }
    }
    return res.status(500).json({ status: "error", workflow_status: "unknown" });
  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

router.post("/api/check-approvals", async (req, res) => {
  const githubToken = process.env.GITHUB_TOKEN;
  if (!githubToken) {
    return res.json({
      status: "success",
      message: "Approval check simulated (GITHUB_TOKEN not set).",
    });
  }
  let poId = req.body?.po_id ?? null;
  const poNumber = req.body?.po_number;
  if (poId == null && poNumber && hasDatabase()) {
    try {
      const rows = await query("SELECT id FROM po_log WHERE po_number = $1 LIMIT 1", [
        String(poNumber).trim(),
      ]);
      if (rows[0]?.id != null) poId = rows[0].id;
    } catch {
      // ignore lookup failure
    }
  }
  try {
    const payload = { ref: "main" };
    if (poId != null && String(poId).trim() !== "") {
      payload.inputs = { po_id: String(Number.parseInt(poId, 10)) };
    }
    const resp = await fetch(
      "https://api.github.com/repos/cathkinfinance-za/financial-controls-engine/actions/workflows/process_replies.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${githubToken}`,
          Accept: "application/vnd.github.v3+json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    );
    if (resp.status === 204) {
      return res.json({
        status: "success",
        message: "Approval check initiated. Incoming email responses are being processed!",
      });
    }
    return res.status(500).json({ status: "error", message: `Failed to dispatch workflow (HTTP ${resp.status})` });
  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

export default router;
