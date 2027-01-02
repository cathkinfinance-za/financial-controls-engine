import { Router } from "express";
import { formatZAR } from "../db.js";
import {
  getSpendExplorerData,
  getDrilldownTransactions,
  formatMonthFullLabel,
} from "../services/spend_explorer.js";

const router = Router();

const ALLOWED_DIRECTIONS = new Set(["payments", "receipts", "all"]);
const ALLOWED_MODES = new Set(["gl", "supplier"]);
const ALLOWED_GROUPS = new Set(["all", "operating_exp", "reserve_exp", "operating_inc", "reserve_inc"]);

function sanitizeCsvCell(val) {
  if (val == null) return "";
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "0";
  let str = String(val).replace(/\r?\n/g, " ");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

router.get("/spend_explorer", async (req, res, next) => {
  try {
    const initialTab = ALLOWED_MODES.has(req.query.tab) ? req.query.tab : "gl";
    const direction = ALLOWED_DIRECTIONS.has(req.query.direction) ? req.query.direction : "payments";
    const accountGroup = ALLOWED_GROUPS.has(req.query.group) ? req.query.group : "operating_exp";
    const upToMonth = /^[a-z]{3}_\d{4}$/.test(String(req.query.upTo || ""))
      ? String(req.query.upTo)
      : "";
    const focusMonth = /^[a-z]{3}_\d{4}$/.test(String(req.query.focus || ""))
      ? String(req.query.focus)
      : "";

    const data = await getSpendExplorerData({
      upToMonth,
      focusMonth,
      direction,
    });

    res.render("spend_explorer", {
      ...data,
      initialTab,
      accountGroup,
      upToLabel: formatMonthFullLabel(data.upToMonth),
      focusLabel: formatMonthFullLabel(data.focusMonth),
      formatZAR,
    });
  } catch (err) {
    console.error("[Spend Explorer Page Error]", err);
    next(err);
  }
});

router.get("/api/spend-explorer/transactions", async (req, res) => {
  try {
    const mode = ALLOWED_MODES.has(req.query.mode) ? req.query.mode : "gl";
    const key = String(req.query.key || "").trim().slice(0, 200);
    const upToMonth = /^[a-z]{3}_\d{4}$/.test(String(req.query.upTo || ""))
      ? String(req.query.upTo)
      : "";
    const month =
      req.query.month === "all" || /^[a-z]{3}_\d{4}$/.test(String(req.query.month || ""))
        ? String(req.query.month || "all")
        : "all";
    const direction = ALLOWED_DIRECTIONS.has(req.query.direction) ? req.query.direction : "payments";

    if (!key) {
      return res.status(400).json({ error: "A GL code or supplier key is required." });
    }

    const result = await getDrilldownTransactions({
      mode,
      key,
      upToMonth,
      month,
      direction,
    });

    return res.json({ ok: true, ...result });
  } catch (err) {
    console.error("[Spend Explorer Drilldown Error]", err);
    return res.status(500).json({ error: `Failed to load transactions: ${err.message}` });
  }
});

router.get("/api/spend-explorer/export.csv", async (req, res) => {
  try {
    const mode = ALLOWED_MODES.has(req.query.mode) ? req.query.mode : "gl";
    const direction = ALLOWED_DIRECTIONS.has(req.query.direction) ? req.query.direction : "payments";
    const group = ALLOWED_GROUPS.has(req.query.group) ? req.query.group : "all";
    const search = String(req.query.q || "").trim().toLowerCase();
    const upToMonth = /^[a-z]{3}_\d{4}$/.test(String(req.query.upTo || ""))
      ? String(req.query.upTo)
      : "";
    const focusMonth = /^[a-z]{3}_\d{4}$/.test(String(req.query.focus || ""))
      ? String(req.query.focus)
      : "";

    const data = await getSpendExplorerData({
      upToMonth,
      focusMonth,
      direction,
    });

    const lines = [];
    if (mode === "gl") {
      const filtered = data.glRows.filter((r) => {
        if (group !== "all" && r.group !== group) return false;
        if (search) {
          const hay = `${r.gl_code} ${r.description}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      });

      const headers = [
        "GL Code",
        "Description",
        ...data.activeMonths.map((m) => m.shortLabel),
        "To-Date Actual",
        "YTD Budget",
        "Variance",
        "Annual Budget",
        "% YTD Used",
      ];
      lines.push(headers.map(sanitizeCsvCell).join(","));

      for (const r of filtered) {
        const row = [
          r.gl_code,
          r.description,
          ...data.activeMonths.map((m) => Number(r.months[m.key] || 0)),
          r.to_date_ytd,
          r.budget_ytd,
          r.variance,
          r.total_budget,
          `${r.pct_ytd}%`,
        ];
        lines.push(row.map(sanitizeCsvCell).join(","));
      }
    } else {
      const filtered = data.supplierRows.filter((r) => {
        if (search) {
          const hay = `${r.supplier_name} ${r.supplier_code} ${r.gl_codes.join(" ")}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      });

      const headers = [
        "Supplier Name",
        "Supplier Code",
        "Approved Vendor",
        "GL Codes",
        ...data.activeMonths.map((m) => m.shortLabel),
        "To-Date Spend",
        "Transactions",
        "Linked POs",
        "Compliance Rate %",
      ];
      lines.push(headers.map(sanitizeCsvCell).join(","));

      for (const r of filtered) {
        const row = [
          r.supplier_name,
          r.supplier_code || "-",
          r.is_approved_vendor ? "Yes" : "No",
          r.gl_codes.join("; "),
          ...data.activeMonths.map((m) => Number(r.months[m.key] || 0)),
          r.to_date_spend,
          r.tx_count,
          r.linked_po_count,
          `${r.compliance_rate_pct}%`,
        ];
        lines.push(row.map(sanitizeCsvCell).join(","));
      }
    }

    const filename = `cathkin_${mode}_spend_${data.upToMonth}.csv`;
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(lines.join("\n"));
  } catch (err) {
    console.error("[Spend Explorer CSV Error]", err);
    return res.status(500).json({ error: `Export failed: ${err.message}` });
  }
});

export default router;
