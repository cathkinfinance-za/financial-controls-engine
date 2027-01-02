import { formatDateInput } from "../db.js";

let poLinksInitPromise = null;

async function runEnsureCashbookPoLinksTable(queryFn) {
  await queryFn(`
    CREATE TABLE IF NOT EXISTS public.cashbook_po_links (
      id SERIAL PRIMARY KEY,
      transaction_date DATE NOT NULL,
      transaction_text TEXT NOT NULL,
      amount NUMERIC(14,2) NOT NULL,
      gl_code VARCHAR(32),
      po_number VARCHAR(100) NOT NULL,
      linked_by VARCHAR(255),
      notes TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT uq_cashbook_po_links_tx UNIQUE (transaction_date, transaction_text, amount)
    )
  `);

  await queryFn(`
    CREATE INDEX IF NOT EXISTS idx_cashbook_po_links_po
      ON public.cashbook_po_links (po_number)
  `);
}

export function ensureCashbookPoLinksTable(queryFn) {
  if (!poLinksInitPromise) {
    poLinksInitPromise = runEnsureCashbookPoLinksTable(queryFn).catch((err) => {
      poLinksInitPromise = null;
      throw err;
    });
  }
  return poLinksInitPromise;
}

export function normalizeTxAmount(val) {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return "0.00";
  return num.toFixed(2);
}

export function txLinkKey(transactionDate, transactionText, amount) {
  const datePart = formatDateInput(transactionDate);
  const textPart = String(transactionText || "").trim();
  const amtPart = normalizeTxAmount(amount);
  return `${datePart}|${textPart}|${amtPart}`;
}

export function isPoApproved(po) {
  if (!po) return false;
  const sub = String(po.submission_status || "").trim().toLowerCase();
  const calc = String(po.calculated_approval_status || "").trim().toLowerCase();
  const sys = String(po.system_status || "").trim().toLowerCase();

  if (sub === "rejected" || calc === "rejected" || sys.includes("rejected")) {
    return false;
  }
  if (sub === "approved" || calc === "approved") {
    return true;
  }
  if (sys.includes("approved") && !sys.includes("not approved") && !sys.includes("pending")) {
    return true;
  }
  return false;
}

export function evaluateLinkedPoCompliance(auditRow, po) {
  if (!po) {
    return {
      po_number: auditRow?.po_number || null,
      authority_tier: auditRow?.authority_tier || "Unlinked",
      quotes_attached: Number(auditRow?.quotes_attached || 0),
      min_quotes_required: Number(auditRow?.min_quotes_required || 0),
      po_approval_status: auditRow?.po_approval_status || "",
      recommended_vendor: auditRow?.recommended_vendor || "",
      compliance_verdict: "NON-COMPLIANT: Missing Approved PO",
      is_approved: false,
    };
  }

  const approved = isPoApproved(po);
  const quotesProvided = Number.isFinite(Number(po.quotes_provided))
    ? Number(po.quotes_provided)
    : Number(auditRow?.quotes_attached || 0);
  const minQuotesRaw = Number(po.dynamic_min_quotes ?? auditRow?.min_quotes_required ?? 0);
  const minQuotes = Number.isFinite(minQuotesRaw) ? minQuotesRaw : 0;

  let verdict = "COMPLIANT";
  if (!approved) {
    verdict = "NON-COMPLIANT: PO Not Approved";
  } else if (minQuotes > 0 && quotesProvided < minQuotes) {
    verdict = "NON-COMPLIANT: Insufficient Quotes";
  }

  return {
    po_number: po.po_number,
    authority_tier: po.matrix_category || auditRow?.authority_tier || "Standard",
    quotes_attached: quotesProvided,
    min_quotes_required: minQuotes,
    po_approval_status: po.calculated_approval_status || po.submission_status || (approved ? "Approved" : "Pending"),
    recommended_vendor: po.recommended_vendor || auditRow?.recommended_vendor || "",
    compliance_verdict: verdict,
    is_approved: approved,
  };
}

export function applyManualPoLinks(auditRows, links, posByNumber) {
  const linkMap = new Map();
  for (const link of links || []) {
    const key = txLinkKey(link.transaction_date, link.transaction_text, link.amount);
    linkMap.set(key, link);
  }

  return (auditRows || []).map((row) => {
    const key = txLinkKey(row.transaction_date, row.transaction_text, row.amount);
    const manualLink = linkMap.get(key);
    if (!manualLink) {
      return {
        ...row,
        is_manual_po_link: false,
        po_link_notes: "",
      };
    }

    const po = posByNumber.get(String(manualLink.po_number || "").trim().toUpperCase()) || null;
    const evaluated = evaluateLinkedPoCompliance(row, po);

    return {
      ...row,
      po_number: manualLink.po_number,
      authority_tier: evaluated.authority_tier,
      quotes_attached: evaluated.quotes_attached,
      min_quotes_required: evaluated.min_quotes_required,
      po_approval_status: evaluated.po_approval_status,
      recommended_vendor: evaluated.recommended_vendor,
      compliance_verdict: evaluated.compliance_verdict,
      is_manual_po_link: true,
      po_link_notes: manualLink.notes || "",
    };
  });
}

export async function fetchLinkablePos(queryFn) {
  let rows = [];
  try {
    rows = await queryFn(`
      SELECT po_number, description, gl_code, estimated_cost, recommended_vendor,
             submission_status, calculated_approval_status, system_status,
             quotes_provided, dynamic_min_quotes, matrix_category,
             COALESCE(po_date, date) AS po_date
      FROM public.po_log_with_status
      WHERE po_number IS NOT NULL AND TRIM(po_number) <> ''
      ORDER BY COALESCE(po_date, date) DESC NULLS LAST, id DESC
    `);
  } catch {
    rows = await queryFn(`
      SELECT po_number, description, gl_code, estimated_cost, recommended_vendor,
             submission_status, NULL::text AS calculated_approval_status, system_status,
             quotes_provided, 0::integer AS dynamic_min_quotes, NULL::text AS matrix_category,
             COALESCE(po_date, date) AS po_date
      FROM public.po_log
      WHERE po_number IS NOT NULL AND TRIM(po_number) <> ''
      ORDER BY COALESCE(po_date, date) DESC NULLS LAST, id DESC
    `);
  }

  return rows.map((po) => ({
    po_number: String(po.po_number).trim(),
    description: po.description || "",
    gl_code: po.gl_code || "",
    estimated_cost: Number(po.estimated_cost || 0),
    recommended_vendor: po.recommended_vendor || "",
    submission_status: po.submission_status || "",
    calculated_approval_status: po.calculated_approval_status || "",
    system_status: po.system_status || "",
    quotes_provided: Number(po.quotes_provided || 0),
    dynamic_min_quotes: Number(po.dynamic_min_quotes || 0),
    matrix_category: po.matrix_category || "",
    po_date: formatDateInput(po.po_date),
    is_approved: isPoApproved(po),
  }));
}
