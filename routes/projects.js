import { Router } from "express";
import multer from "multer";
import { GoogleGenAI } from "@google/genai";
import { state, formatZAR, hasDatabase, query } from "../db.js";

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });

async function renderProjects(req, res, next) {
  try {
    const projectId = req.params.projectId ? Number(req.params.projectId) : null;
    const messages = req.session.flash ? [...req.session.flash] : [];
    req.session.flash = [];

    let all_projects = [];
    let gl_records = [];
    let project = null;
    let vendors = [];
    let criteria_list = [];
    const scores_map = {};

    if (hasDatabase()) {
      all_projects = await query("SELECT id, project_reference, name FROM projects ORDER BY id DESC");
      gl_records = await query("SELECT gl_code, description FROM master_budget ORDER BY gl_code");

      if (projectId) {
        const projRows = await query("SELECT * FROM projects WHERE id = $1", [projectId]);
        project = projRows[0] || null;
        vendors = await query("SELECT * FROM procurement_options WHERE project_id = $1", [projectId]);
        const rawCriteria = await query(
          "SELECT * FROM project_weightings WHERE project_id = $1 ORDER BY id ASC",
          [projectId]
        );
        criteria_list = rawCriteria.map((c) => ({
          ...c,
          criterion_name: c.criterion_name ?? c.criteria_name ?? "",
        }));

        const vendorRates = {};
        for (const vendor of vendors) {
          vendor.pricing_items = await query(
            "SELECT * FROM options_line_items_pricing WHERE procurement_option_id = $1 ORDER BY id ASC",
            [vendor.id]
          );
          const qty = Number(vendor.total_quantity || 1) > 0 ? Number(vendor.total_quantity || 1) : 1;
          const oneOff = vendor.pricing_items
            .filter((i) => i.cost_type_category === "One-Off Cost")
            .reduce((acc, i) => acc + Number(i.amount || 0), 0);
          const annual = vendor.pricing_items
            .filter((i) => i.cost_type_category === "Annual Cost")
            .reduce((acc, i) => acc + Number(i.amount || 0), 0);

          const projected5yr = oneOff + annual * 5;
          const effectiveRate = projected5yr / qty;
          vendor.projected_5yr_cost = projected5yr;
          vendor.projected_5yr_total = projected5yr || Number(vendor.projected_5yr_total || 0);
          vendor.total_effective_rate = effectiveRate;
          vendorRates[vendor.id] = effectiveRate;
        }

        const positiveRates = Object.values(vendorRates).filter((r) => r > 0);
        const minRate = positiveRates.length > 0 ? Math.min(...positiveRates) : 0;

        for (const vendor of vendors) {
          const rate = vendorRates[vendor.id] || 0;
          vendor.price_score =
            rate > 0 && minRate > 0 ? Math.round((minRate / rate) * 10 * 100) / 100 : 0;
          await query(
            `UPDATE procurement_options
             SET price_score = $1, total_effective_rate = $2, projected_5yr_cost = $3
             WHERE id = $4`,
            [vendor.price_score, vendor.total_effective_rate, vendor.projected_5yr_cost, vendor.id]
          );
        }

        const scoresRaw = await query(
          `SELECT line_item_id, procurement_option_id, weighting_id, score, justification
           FROM options_line_items_non_pricing
           WHERE procurement_option_id IN (SELECT id FROM procurement_options WHERE project_id = $1)`,
          [projectId]
        );
        for (const row of scoresRaw) {
          if (!scores_map[row.weighting_id]) scores_map[row.weighting_id] = {};
          scores_map[row.weighting_id][row.procurement_option_id] = row;
        }
      }
    } else {
      all_projects = [...state.projects]
        .sort((a, b) => b.id - a.id)
        .map((p) => ({ id: p.id, project_reference: p.project_reference, name: p.name }));
      gl_records = [...state.master_budget]
        .sort((a, b) => a.gl_code.localeCompare(b.gl_code))
        .map((b) => ({ gl_code: b.gl_code, description: b.description }));

      if (projectId) {
        project = state.projects.find((p) => p.id === projectId) || null;
        vendors = state.procurement_options.filter((v) => v.project_id === projectId);
        criteria_list = state.project_weightings
          .filter((w) => w.project_id === projectId)
          .sort((a, b) => a.id - b.id);

        const vendorRates = {};
        for (const vendor of vendors) {
          vendor.pricing_items = state.options_line_items_pricing
            .filter((i) => i.procurement_option_id === vendor.id)
            .sort((a, b) => a.id - b.id);
          const qty = Number(vendor.total_quantity || 1) > 0 ? Number(vendor.total_quantity || 1) : 1;
          const oneOff = vendor.pricing_items
            .filter((i) => i.cost_type_category === "One-Off Cost")
            .reduce((acc, i) => acc + Number(i.amount || 0), 0);
          const annual = vendor.pricing_items
            .filter((i) => i.cost_type_category === "Annual Cost")
            .reduce((acc, i) => acc + Number(i.amount || 0), 0);
          const projected5yr = oneOff + annual * 5;
          vendor.projected_5yr_cost = projected5yr;
          vendor.projected_5yr_total = projected5yr;
          vendor.total_effective_rate = projected5yr / qty;
          vendorRates[vendor.id] = vendor.total_effective_rate;
        }
        const positiveRates = Object.values(vendorRates).filter((r) => r > 0);
        const minRate = positiveRates.length > 0 ? Math.min(...positiveRates) : 0;
        for (const vendor of vendors) {
          const rate = vendorRates[vendor.id] || 0;
          vendor.price_score =
            rate > 0 && minRate > 0 ? Math.round((minRate / rate) * 10 * 100) / 100 : 0;
        }
        const vendorIds = new Set(vendors.map((v) => v.id));
        for (const row of state.options_line_items_non_pricing) {
          if (!vendorIds.has(row.procurement_option_id)) continue;
          if (!scores_map[row.weighting_id]) scores_map[row.weighting_id] = {};
          scores_map[row.weighting_id][row.procurement_option_id] = row;
        }
      }
    }

    res.render("projects", {
      project,
      vendors,
      criteria_list,
      scores_map,
      all_projects,
      gl_records,
      messages,
      formatZAR,
    });
  } catch (err) {
    next(err);
  }
}

router.get("/projects", renderProjects);
router.get("/projects/:projectId", renderProjects);

router.post("/create-project", async (req, res, next) => {
  try {
    const rawWeight = Number.parseFloat(req.body.price_weighting || "30") || 30;
    const priceWeighting = rawWeight > 1 ? rawWeight / 100 : rawWeight;
    let newId;

    if (hasDatabase()) {
      const rows = await query(
        `INSERT INTO projects (
          project_reference, name, project_description, project_objective,
          ai_prompt_adjustments, phase1_prompt_adjustments, gl_code, gl_title, gl_sub,
          price_weighting, executive_sourcing_recommendation
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING id`,
        [
          req.body.project_reference || "",
          req.body.name || "",
          req.body.project_description || "",
          req.body.project_objective || "",
          req.body.ai_prompt_adjustments || "",
          req.body.phase1_prompt_adjustments || "",
          req.body.gl_code || "",
          req.body.gl_title || "",
          req.body.gl_sub || "",
          priceWeighting,
          req.body.executive_sourcing_recommendation || "",
        ]
      );
      newId = rows[0].id;
    } else {
      newId = state.nextIds.projects++;
      state.projects.push({
        id: newId,
        project_reference: req.body.project_reference || "",
        name: req.body.name || "",
        project_description: req.body.project_description || "",
        project_objective: req.body.project_objective || "",
        ai_prompt_adjustments: req.body.ai_prompt_adjustments || "",
        phase1_prompt_adjustments: req.body.phase1_prompt_adjustments || "",
        gl_code: req.body.gl_code || "",
        gl_title: req.body.gl_title || "",
        gl_sub: req.body.gl_sub || "",
        price_weighting: priceWeighting,
        latest_ai_status: "Ready",
        recalculate_matrix: false,
        executive_sourcing_recommendation: req.body.executive_sourcing_recommendation || "",
        executive_recommendation_html: "",
      });
    }

    req.session.flash = ["New project created successfully."];
    res.redirect(`/projects/${newId}`);
  } catch (err) {
    next(err);
  }
});

router.post("/upload-quote", upload.single("quote_file"), async (req, res) => {
  const rawProjectId = Number.parseInt(req.body.project_id || "1", 10);
  const projectId = Number.isNaN(rawProjectId) ? 1 : rawProjectId;
  const vendorName = (req.body.vendor_name || "").trim();

  try {
    if (hasDatabase()) {
      const existing = await query("SELECT id FROM projects WHERE id = $1", [projectId]);
      if (!existing.length) {
        await query(
          `INSERT INTO projects (id, project_reference, name, project_description)
           VALUES ($1, $2, $3, $4)`,
          [projectId, `2026_${String(projectId).padStart(2, "0")}`, `New Project #${projectId}`, "Initial Evaluation"]
        );
      }
      if (req.file?.originalname) {
        const hex = "\\x" + req.file.buffer.toString("hex");
        await query(
          `INSERT INTO procurement_options (project_id, vendor_name, quote_filename, quote_file_bytes)
           VALUES ($1, $2, $3, $4::bytea)`,
          [projectId, vendorName, req.file.originalname, hex]
        );
        req.session.flash = [`Quote for '${vendorName}' uploaded successfully.`];
      } else {
        req.session.flash = ["No valid file selected for upload."];
      }
    } else {
      if (!state.projects.find((p) => p.id === projectId)) {
        state.projects.push({
          id: projectId,
          project_reference: `2026_${String(projectId).padStart(2, "0")}`,
          name: `New Project #${projectId}`,
          project_description: "Initial Evaluation",
          project_objective: "",
          ai_prompt_adjustments: "",
          phase1_prompt_adjustments: "",
          gl_code: "",
          price_weighting: 0.3,
          latest_ai_status: "Ready",
          executive_sourcing_recommendation: "",
          executive_recommendation_html: "",
        });
      }
      if (req.file?.originalname) {
        state.procurement_options.push({
          id: state.nextIds.procurement_options++,
          project_id: projectId,
          vendor_name: vendorName || "Vendor",
          quote_filename: req.file.originalname,
          quote_file_bytes: req.file.buffer,
          total_quantity: 1,
          unit_of_measure: "unit",
          price_score: 0,
          total_effective_rate: 0,
          projected_5yr_cost: 0,
          projected_5yr_total: 0,
          analysis_sheet_html: "",
        });
        req.session.flash = [`Quote for '${vendorName}' uploaded successfully.`];
      } else {
        req.session.flash = ["No valid file selected for upload."];
      }
    }
  } catch (err) {
    req.session.flash = [`Error uploading quote: ${err.message}`];
  }
  res.redirect(`/projects/${projectId}`);
});

router.get("/view-quote/:optionId", async (req, res, next) => {
  try {
    const optionId = Number(req.params.optionId);
    let record = null;
    if (hasDatabase()) {
      const rows = await query(
        "SELECT quote_filename, quote_file_bytes FROM procurement_options WHERE id = $1",
        [optionId]
      );
      record = rows[0] || null;
    } else {
      record = state.procurement_options.find((o) => o.id === optionId) || null;
    }

    if (!record || !record.quote_file_bytes) {
      return res.status(404).send("Quote not found");
    }

    const buf = toBuffer(record.quote_file_bytes);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${record.quote_filename || `quote_${optionId}.pdf`}"`
    );
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

router.post("/delete-vendor/:optionId", async (req, res, next) => {
  try {
    const optionId = Number(req.params.optionId);
    let projectId = null;
    if (hasDatabase()) {
      const rows = await query("SELECT project_id FROM procurement_options WHERE id = $1", [optionId]);
      projectId = rows[0]?.project_id || null;
      await query("DELETE FROM options_line_items_pricing WHERE procurement_option_id = $1", [optionId]);
      await query("DELETE FROM options_line_items_non_pricing WHERE procurement_option_id = $1", [optionId]);
      await query("DELETE FROM procurement_options WHERE id = $1", [optionId]);
    } else {
      const idx = state.procurement_options.findIndex((o) => o.id === optionId);
      projectId = idx >= 0 ? state.procurement_options[idx].project_id : null;
      if (idx >= 0) {
        state.procurement_options.splice(idx, 1);
        state.options_line_items_pricing = state.options_line_items_pricing.filter(
          (i) => i.procurement_option_id !== optionId
        );
        state.options_line_items_non_pricing = state.options_line_items_non_pricing.filter(
          (i) => i.procurement_option_id !== optionId
        );
      }
    }
    req.session.flash = ["Vendor option deleted."];
    res.redirect(projectId ? `/projects/${projectId}` : "/projects");
  } catch (err) {
    next(err);
  }
});

router.post("/update-project/:projectId", async (req, res) => {
  const projectId = Number(req.params.projectId);
  const rawWeight = Number.parseFloat(req.body.price_weighting || "30") || 30;
  const priceWeighting = rawWeight > 1 ? rawWeight / 100 : rawWeight;
  const deletedCriteria = toArray(req.body.deleted_criteria_ids).map(Number).filter((n) => !Number.isNaN(n));
  const deletedItems = toArray(req.body.deleted_item_ids).map(Number).filter((n) => !Number.isNaN(n));

  try {
    if (hasDatabase()) {
      await query(
        `UPDATE projects
         SET project_reference = $1, name = $2, project_description = $3, project_objective = $4,
             ai_prompt_adjustments = $5, phase1_prompt_adjustments = $6, gl_code = $7,
             gl_title = $8, gl_sub = $9, price_weighting = $10, executive_sourcing_recommendation = $11
         WHERE id = $12`,
        [
          req.body.project_reference || "",
          req.body.name || "",
          req.body.project_description || "",
          req.body.project_objective || "",
          req.body.ai_prompt_adjustments || "",
          req.body.phase1_prompt_adjustments || "",
          req.body.gl_code || "",
          req.body.gl_title || "",
          req.body.gl_sub || "",
          priceWeighting,
          req.body.executive_sourcing_recommendation || "",
          projectId,
        ]
      );

      for (const cid of deletedCriteria) {
        await query("DELETE FROM project_weightings WHERE id = $1", [cid]);
      }
      for (const iid of deletedItems) {
        await query("DELETE FROM options_line_items_pricing WHERE id = $1", [iid]);
      }

      for (const [key, value] of Object.entries(req.body)) {
        if (key.startsWith("pricing_name_") && !key.startsWith("pricing_name_new_")) {
          const id = Number(key.replace("pricing_name_", ""));
          if (!Number.isNaN(id)) {
            await query("UPDATE options_line_items_pricing SET cost_component_name = $1 WHERE id = $2", [value, id]);
          }
        } else if (key.startsWith("pricing_amount_") && !key.startsWith("pricing_amount_new_")) {
          const id = Number(key.replace("pricing_amount_", ""));
          if (!Number.isNaN(id)) {
            await query("UPDATE options_line_items_pricing SET amount = $1 WHERE id = $2", [Number.parseFloat(value || "0") || 0, id]);
          }
        } else if (key.startsWith("criterion_name_") && !key.startsWith("criterion_name_new_")) {
          const id = Number(key.replace("criterion_name_", ""));
          if (!Number.isNaN(id)) {
            try {
              await query("UPDATE project_weightings SET criterion_name = $1 WHERE id = $2", [value, id]);
            } catch {
              await query("UPDATE project_weightings SET criteria_name = $1 WHERE id = $2", [value, id]);
            }
          }
        } else if (key.startsWith("criteria_weight_") && !key.startsWith("criteria_weight_new_")) {
          const id = Number(key.replace("criteria_weight_", ""));
          if (!Number.isNaN(id)) {
            await query("UPDATE project_weightings SET weight_percent = $1 WHERE id = $2", [Number.parseFloat(value || "0") || 0, id]);
          }
        }
      }
    } else {
      const project = state.projects.find((p) => p.id === projectId);
      if (project) {
        project.project_reference = req.body.project_reference ?? project.project_reference;
        project.name = req.body.name ?? project.name;
        project.project_description = req.body.project_description ?? "";
        project.project_objective = req.body.project_objective ?? "";
        project.ai_prompt_adjustments = req.body.ai_prompt_adjustments ?? "";
        project.phase1_prompt_adjustments = req.body.phase1_prompt_adjustments ?? "";
        project.gl_code = req.body.gl_code ?? "";
        project.price_weighting = priceWeighting;
        project.executive_sourcing_recommendation = req.body.executive_sourcing_recommendation ?? "";
      }
    }
    req.session.flash = ["Project definitions and weightings updated successfully."];
  } catch (err) {
    req.session.flash = [`Error updating project: ${err.message}`];
  }
  res.redirect(`/projects/${projectId}`);
});

router.post("/execute-phase1/:projectId", async (req, res) => {
  const projectId = Number(req.params.projectId);
  if (hasDatabase()) {
    try {
      await query(
        "UPDATE projects SET phase1_prompt_adjustments = $1, latest_ai_status = 'Phase 1 Criteria Ready' WHERE id = $2",
        [req.body.phase1_prompt_adjustments || "", projectId]
      );
      req.session.flash = ["Phase 1 prompt adjustments saved."];
    } catch (err) {
      req.session.flash = [`Error in Phase 1: ${err.message}`];
    }
  } else {
    req.session.flash = ["Phase 1 updated (in-memory mode)."];
  }
  res.redirect(`/projects/${projectId}`);
});

router.post("/execute-phase2b/:projectId", async (req, res) => {
  const projectId = Number(req.params.projectId);
  if (hasDatabase()) {
    try {
      await query(
        "UPDATE projects SET ai_prompt_adjustments = $1, latest_ai_status = 'Phase 2 Complete' WHERE id = $2",
        [req.body.ai_prompt_adjustments || "", projectId]
      );
      req.session.flash = ["Phase 2b prompt adjustments saved."];
    } catch (err) {
      req.session.flash = [`Error in Phase 2: ${err.message}`];
    }
  } else {
    req.session.flash = ["Phase 2b updated (in-memory mode)."];
  }
  res.redirect(`/projects/${projectId}`);
});

router.post("/recalculate-matrix/:projectId", async (req, res) => {
  const projectId = Number(req.params.projectId);
  const rawWeight = Number.parseFloat(req.body.price_weighting || "30") || 30;
  const priceWeighting = rawWeight > 1 ? rawWeight / 100 : rawWeight;
  if (hasDatabase()) {
    await query("UPDATE projects SET price_weighting = $1, recalculate_matrix = TRUE WHERE id = $2", [
      priceWeighting,
      projectId,
    ]);
  }
  req.session.flash = ["Matrix recalculated with updated weightings."];
  res.redirect(`/projects/${projectId}`);
});

router.post("/generate-recommendation/:projectId", async (req, res) => {
  const projectId = Number(req.params.projectId);
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    req.session.flash = ["GEMINI_API_KEY is missing; configure it in AI Studio Secrets to generate recommendations."];
    return res.redirect(`/projects/${projectId}`);
  }

  try {
    if (hasDatabase()) {
      const [project] = await query("SELECT * FROM projects WHERE id = $1", [projectId]);
      const vendors = await query("SELECT * FROM procurement_options WHERE project_id = $1", [projectId]);
      if (!project || !vendors.length) {
        req.session.flash = ["Cannot generate recommendation without project and vendor options."];
        return res.redirect(`/projects/${projectId}`);
      }
      const [recRow] = await query(
        "SELECT prompt_template, selected_model FROM system_prompts WHERE process = 'executive_recommendation' AND is_active = TRUE"
      );
      const [compRow] = await query(
        "SELECT prompt_template FROM system_prompts WHERE process = 'Company assessment' AND is_active = TRUE"
      );

      const sortedScore = [...vendors].sort(
        (a, b) => Number(b.final_weighted_score_output || 0) - Number(a.final_weighted_score_output || 0)
      );
      const sortedCost = [...vendors].sort(
        (a, b) => Number(a.projected_5yr_total || Infinity) - Number(b.projected_5yr_total || Infinity)
      );
      const winner = sortedScore[0];
      const cheapest = sortedCost[0];

      let taskPrompt = recRow?.prompt_template || "";
      taskPrompt = taskPrompt
        .replaceAll("{winner_name}", winner?.vendor_name || "N/A")
        .replaceAll("{winning_score}", Number(winner?.final_weighted_score_output || 0).toFixed(1))
        .replaceAll("{cheapest_vendor}", cheapest?.vendor_name || "N/A")
        .replaceAll("{min_cost}", Math.round(Number(cheapest?.projected_5yr_total || 0)).toLocaleString("en-US"));

      const fullPrompt = `=== COMPANY & SYSTEM DIRECTIVES ===\n${compRow?.prompt_template || ""}\n\n=== PROJECT DETAILS ===\nProject Name: ${project.name}\nProject Reference: ${project.project_reference}\n\n=== EVALUATION DATA & INSTRUCTIONS ===\n${taskPrompt}`;
      const ai = new GoogleGenAI({ apiKey });
      const response = await ai.models.generateContent({
        model: recRow?.selected_model || "gemini-2.5-flash",
        contents: fullPrompt,
      });
      const text = (response.text || "").trim() || "No content generated.";
      await query(
        "UPDATE projects SET executive_sourcing_recommendation = $1, latest_ai_status = 'Recommendation Generated' WHERE id = $2",
        [text, projectId]
      );
      req.session.flash = ["Executive sourcing recommendation successfully generated!"];
    }
  } catch (err) {
    req.session.flash = [`Error generating recommendation: ${err.message}`];
  }
  res.redirect(`/projects/${projectId}`);
});

router.post("/generate-recommendation-html/:projectId", async (req, res) => {
  const projectId = Number(req.params.projectId);
  if (hasDatabase()) {
    try {
      const [project] = await query("SELECT name, executive_sourcing_recommendation FROM projects WHERE id = $1", [projectId]);
      const text = req.body.executive_sourcing_recommendation || project?.executive_sourcing_recommendation || "";
      const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${escapeHtml(project?.name || "Recommendation")}</title></head><body style="font-family:sans-serif;padding:32px;max-width:850px;margin:auto;line-height:1.6;"><h1>${escapeHtml(project?.name || "Executive Recommendation")}</h1><div style="white-space:pre-wrap;">${escapeHtml(text)}</div></body></html>`;
      await query("UPDATE projects SET executive_recommendation_html = $1 WHERE id = $2", [html, projectId]);
      req.session.flash = ["Recommendation HTML updated."];
    } catch (err) {
      req.session.flash = [`Error updating HTML: ${err.message}`];
    }
  }
  res.redirect(`/projects/${projectId}`);
});

router.get("/project/:projectId/executive-recommendation", async (req, res) => {
  const projectId = Number(req.params.projectId);
  let html = null;
  if (hasDatabase()) {
    const rows = await query("SELECT executive_recommendation_html FROM projects WHERE id = $1", [projectId]);
    html = rows[0]?.executive_recommendation_html || null;
  } else {
    html = state.projects.find((p) => p.id === projectId)?.executive_recommendation_html || null;
  }
  if (!html) {
    req.session.flash = ["Executive recommendation HTML has not been generated yet."];
    return res.redirect(`/projects/${projectId}`);
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(html);
});

function toBuffer(val) {
  if (Buffer.isBuffer(val)) return val;
  if (val instanceof Uint8Array) return Buffer.from(val);
  if (typeof val === "string" && val.startsWith("\\x")) {
    return Buffer.from(val.slice(2), "hex");
  }
  return Buffer.from(val || "");
}

function toArray(val) {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}

function escapeHtml(str) {
  return String(str).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export default router;
