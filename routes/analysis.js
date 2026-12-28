import { Router } from "express";
import { state, hasDatabase, query } from "../db.js";

const router = Router();

router.post("/api/v1/analyze-documents", (req, res) => {
  res.status(501).json({ error: "Document analysis route not yet migrated to Node.js" });
});

router.post("/api/v1/analyze-documents/:projectId", (req, res) => {
  res.status(501).json({ error: "Batch document analysis route not yet migrated to Node.js" });
});

router.get("/api/v1/view-analysis/:optionId", async (req, res, next) => {
  try {
    const optionId = Number(req.params.optionId);
    let row = null;
    if (hasDatabase()) {
      const rows = await query(
        "SELECT vendor_name, analysis_sheet_html FROM procurement_options WHERE id = $1",
        [optionId]
      );
      row = rows[0] || null;
    } else {
      row = state.procurement_options.find((o) => o.id === optionId) || null;
    }

    if (!row || !row.analysis_sheet_html) {
      return res.status(404).send("Analysis sheet not found.");
    }
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${row.vendor_name} - Detailed Analysis Sheet</title>
</head>
<body style="font-family:sans-serif;background:#f8fafc;padding:32px;color:#1e293b;">
  <div style="max-width:1000px;margin:0 auto;background:#fff;padding:32px;border-radius:12px;border:1px solid #e2e8f0;">
    <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e2e8f0;padding-bottom:16px;margin-bottom:24px;">
      <h1 style="margin:0;font-size:22px;">${row.vendor_name} Analysis Sheet</h1>
      <button onclick="window.print()" style="padding:6px 12px;cursor:pointer;">Print / Export PDF</button>
    </div>
    <div>${row.analysis_sheet_html}</div>
  </div>
</body>
</html>`);
  } catch (err) {
    next(err);
  }
});

export default router;
