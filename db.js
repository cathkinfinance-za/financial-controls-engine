import { neon } from "@neondatabase/serverless";

let cachedUrl = null;
let cachedSql = null;

export function hasDatabase() {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim());
}

export function getSql() {
  const url = (process.env.DATABASE_URL || "").trim();
  if (!url) {
    throw new Error("DATABASE_URL environment variable is missing.");
  }
  if (!cachedSql || cachedUrl !== url) {
    cachedSql = neon(url);
    cachedUrl = url;
  }
  return cachedSql;
}

export async function query(text, params = []) {
  const sql = getSql();
  return await sql.query(text, params);
}

// In-memory fallback data store used only when DATABASE_URL is not configured.
export const state = {
  nextIds: {
    approval_matrix: 6,
    approvers: 2,
    master_budget: 7,
    po_log: 2,
    workflow_control_log: 3,
    system_prompts: 6,
    approved_vendors: 3,
    projects: 2,
    procurement_options: 1,
    project_weightings: 1,
    options_line_items_pricing: 1,
    options_line_items_non_pricing: 1,
    meeting_minutes: 2,
    meeting_action_items: 2,
    meeting_attachments: 1,
    cashbook_audit: 4,
  },
  approvers: [
    {
      id: 1,
      email: "demo@cathkinestates.local",
      password_hash: "demo123",
      role: "Finance Administrator",
      approval_permission: "Finance Review",
      Name: "Demo",
      Surname: "Approver",
    },
  ],
  approval_matrix: [
    {
      id: 1,
      matrix_category: "Operational (Low Value)",
      description: "Routine budgeted operational expenditure under R10,000",
      min_value: 0,
      max_value: 10000,
      reviewer_roles: "Estate Manager",
      quotes_required: 1,
      approver_roles: "Estate Manager",
      applicable_controls: "Single written quote from accredited vendor",
      compliance_audit_requirement: "Invoice & quote retained",
      response_time_limit_days: 3,
      min_responses_required: 1,
    },
    {
      id: 2,
      matrix_category: "Operational (Mid Value)",
      description: "Budgeted operational expenditure R10,001 to R50,000",
      min_value: 10000.01,
      max_value: 50000,
      reviewer_roles: "Finance Committee",
      quotes_required: 2,
      approver_roles: "Chair / Approval Authority",
      applicable_controls: "Minimum two independent written quotes",
      compliance_audit_requirement: "Digital email sign-off captured in audit log",
      response_time_limit_days: 5,
      min_responses_required: 1,
    },
    {
      id: 3,
      matrix_category: "Capital Expenditure",
      description: "Transactions over R50,000 or capital tenders",
      min_value: 50000.01,
      max_value: null,
      reviewer_roles: "Finance Committee",
      quotes_required: 3,
      approver_roles: "Board Approval Authority",
      applicable_controls: "Minimum three independent written quotes + comparison matrix",
      compliance_audit_requirement: "Formal board digital sign-off & audit trail",
      response_time_limit_days: 7,
      min_responses_required: 2,
    },
    {
      id: 4,
      matrix_category: "Unbudgeted Expenditure",
      description: "Expenditure exceeding remaining annual GL budget",
      min_value: 0,
      max_value: null,
      reviewer_roles: "Finance Committee",
      quotes_required: 3,
      approver_roles: "Extraordinary Board / HOA Approval",
      applicable_controls: "Mandatory Finance Review before approval dispatch",
      compliance_audit_requirement: "Board resolution & full audit trail",
      response_time_limit_days: 7,
      min_responses_required: 2,
    },
    {
      id: 5,
      matrix_category: "Emergency Expenditure",
      description: "Urgent safety, security, or critical infrastructure repairs",
      min_value: 0,
      max_value: null,
      reviewer_roles: "Estate Manager, Finance Chair",
      quotes_required: 1,
      approver_roles: "Board Chair (6-hour escalation)",
      applicable_controls: "Post-event ratification required at next Board meeting",
      compliance_audit_requirement: "Emergency justification & retrospective sign-off",
      response_time_limit_days: 1,
      min_responses_required: 1,
    },
  ],
  master_budget: [
    {
      id: 1,
      gl_code: "1000/010",
      description: "Levy Income - Standard",
      oct_2026: 450000,
      sep_2026: 450000,
      aug_2026: 445000,
      ytd: 3580000,
      budget_ytd: 3600000,
      total_budget: 5400000,
      variance: 20000,
    },
    {
      id: 2,
      gl_code: "1000/020",
      description: "Interest & Recoveries",
      oct_2026: 18500,
      sep_2026: 19200,
      aug_2026: 17800,
      ytd: 142000,
      budget_ytd: 160000,
      total_budget: 240000,
      variance: 18000,
    },
    {
      id: 3,
      gl_code: "2000/010",
      description: "Security Services",
      oct_2026: 185000,
      sep_2026: 185000,
      aug_2026: 185000,
      ytd: 1480000,
      budget_ytd: 1480000,
      total_budget: 2220000,
      variance: 740000,
    },
    {
      id: 4,
      gl_code: "2000/020",
      description: "Estate Maintenance & Repairs",
      oct_2026: 62000,
      sep_2026: 48000,
      aug_2026: 54000,
      ytd: 445000,
      budget_ytd: 400000,
      total_budget: 600000,
      variance: 155000,
    },
    {
      id: 5,
      gl_code: "2000/030",
      description: "Electricity & Utilities",
      oct_2026: 74000,
      sep_2026: 71500,
      aug_2026: 69000,
      ytd: 562000,
      budget_ytd: 520000,
      total_budget: 780000,
      variance: 218000,
    },
    {
      id: 6,
      gl_code: "2000/040",
      description: "Landscaping & Grounds",
      oct_2026: 31000,
      sep_2026: 29500,
      aug_2026: 30000,
      ytd: 238000,
      budget_ytd: 240000,
      total_budget: 360000,
      variance: 122000,
    },
  ],
  po_log: [],
  workflow_control_log: [],
  system_prompts: [
    {
      process: "Quote evaluation",
      prompt_key: "quote_evaluation",
      prompt_template:
        "Evaluate PO {po_num} ({desc_val}) for R{cost} under GL {gl_code_val}. Vendor: {user_recommended_vendor}. COI: {coi_details}. Justification: {user_justification}.",
      description: "Evaluates attached PO quotes against governance thresholds and budget.",
      is_active: true,
      selected_model: "gemini-2.5-flash",
      updated_at: new Date().toISOString(),
    },
  ],
  approved_vendors: [],
  projects: [],
  procurement_options: [],
  project_weightings: [],
  options_line_items_pricing: [],
  options_line_items_non_pricing: [],
  meeting_minutes: [],
  meeting_action_items: [],
  meeting_attachments: [],
  weconnectu_report_logs: [
    { report_month: "2026-10-01", key: "oct_2026", label: "October 2026", report_url: "https://app.weconnectu.co.za" },
    { report_month: "2026-09-01", key: "sep_2026", label: "September 2026", report_url: "https://app.weconnectu.co.za" },
    { report_month: "2026-08-01", key: "aug_2026", label: "August 2026", report_url: "https://app.weconnectu.co.za" },
  ],
  expenditure_ai_cache: new Map(),
  monthly_budget_snapshots: new Map(),
  cashbook_po_links: [],
  cashbook_audit: [],
};

export async function getBudgetSummary(glCode) {
  if (!glCode) return {};
  if (hasDatabase()) {
    const rows = await query(
      `SELECT
        COALESCE(ytd, 0.00) AS ytd_actual,
        COALESCE(total_budget, 0.00) AS total_annual_budget,
        COALESCE(budget_ytd, 0.00) AS budget_ytd,
        LEAST(
          ROUND(COALESCE(total_budget, 0.00) / 6.0, 2),
          GREATEST(0.00, COALESCE(total_budget, 0.00) - COALESCE(ytd, 0.00))
        ) AS buffer_pool,
        COALESCE(variance, 0.00) AS variance
      FROM master_budget
      WHERE gl_code = $1`,
      [glCode]
    );
    return rows[0] || {};
  }

  const row = state.master_budget.find((b) => b.gl_code === glCode);
  if (!row) return {};
  const totalBudget = Number(row.total_budget || 0);
  const ytd = Number(row.ytd || 0);
  const bufferPool = Math.min(
    Math.round((totalBudget / 6) * 100) / 100,
    Math.max(0, totalBudget - ytd)
  );
  return {
    ytd_actual: ytd,
    total_annual_budget: totalBudget,
    budget_ytd: Number(row.budget_ytd || 0),
    buffer_pool: bufferPool,
    variance: Number(row.variance || 0),
  };
}

export async function getApplicableApprovalRule(expenseType, isBudgeted, estimatedCost) {
  const cost = Number(estimatedCost || 0);
  let catFilter = "%Operational%";
  if (expenseType === "Emergency") catFilter = "%Emergency%";
  else if (isBudgeted === "No") catFilter = "%Unbudgeted%";
  else if (expenseType === "Service Contract") catFilter = "%Service Provider Contracts%";
  else if (expenseType === "Capital") catFilter = "%Capital Expenditure%";

  if (hasDatabase()) {
    let rows = await query(
      `SELECT * FROM approval_matrix
       WHERE matrix_category ILIKE $1
         AND min_value <= $2
         AND (max_value >= $3 OR max_value IS NULL)
       ORDER BY min_value DESC
       LIMIT 1`,
      [catFilter, cost, cost]
    );
    if (!rows.length) {
      rows = await query(
        `SELECT * FROM approval_matrix
         WHERE min_value <= $1
           AND (max_value >= $2 OR max_value IS NULL)
         ORDER BY min_value DESC
         LIMIT 1`,
        [cost, cost]
      );
    }
    return rows[0] || null;
  }

  const kw = catFilter.replace(/%/g, "").toLowerCase();
  const byCategory = state.approval_matrix
    .filter(
      (r) =>
        r.matrix_category.toLowerCase().includes(kw) &&
        Number(r.min_value ?? 0) <= cost &&
        (r.max_value === null || r.max_value === undefined || Number(r.max_value) >= cost)
    )
    .sort((a, b) => Number(b.min_value ?? 0) - Number(a.min_value ?? 0));
  return byCategory[0] || null;
}

export function formatDateInput(val) {
  if (!val) return "";
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  const str = String(val);
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? str : d.toISOString().slice(0, 10);
}

export function formatZAR(value, decimals = 2) {
  const num = Number(value || 0);
  return num.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}
