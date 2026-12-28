import { Router } from "express";
import multer from "multer";
import { state, hasDatabase, query, formatDateInput } from "../db.js";

const router = Router();
const upload = multer();

router.get("/approved_vendors_ui", (req, res) => {
  res.render("approved_vendors");
});

router.get("/api/approved_vendors", async (req, res) => {
  try {
    if (hasDatabase()) {
      const rows = await query(
        `SELECT id, vendor_name, match_pattern, supplier_code, gl_code,
                monthly_threshold_amount, last_approval_date,
                expiry_date, approval_reference, is_active, notes
         FROM public.approved_vendors
         ORDER BY vendor_name ASC`
      );
      const data = rows.map((r) => ({
        ...r,
        last_approval_date: formatDateInput(r.last_approval_date),
        expiry_date: formatDateInput(r.expiry_date) || null,
      }));
      return res.json({ status: "success", data });
    }
    const data = [...state.approved_vendors].sort((a, b) =>
      a.vendor_name.localeCompare(b.vendor_name)
    );
    return res.json({ status: "success", data });
  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

router.post("/api/approved_vendors/add", upload.none(), async (req, res) => {
  try {
    const data = req.body || {};
    const vendor_name = (data.vendor_name || "").trim();
    const match_pattern = (data.match_pattern || "").trim() || vendor_name;
    const supplier_code = data.supplier_code ? String(data.supplier_code).trim().toUpperCase() : null;
    const gl_code = data.gl_code ? String(data.gl_code).trim() : null;
    const monthly_threshold_amount = Number.parseFloat(data.monthly_threshold_amount || "0") || 0;
    const last_approval_date = data.last_approval_date || "";
    const expiry_date = data.expiry_date || null;
    const approval_reference = data.approval_reference || null;
    const notes = data.notes || null;

    if (!vendor_name || !match_pattern || !last_approval_date) {
      return res.status(400).json({
        status: "error",
        message: "Vendor name, transaction description match pattern, and approval date are required.",
      });
    }

    if (hasDatabase()) {
      const rows = await query(
        `INSERT INTO public.approved_vendors (
          vendor_name, match_pattern, supplier_code, gl_code, monthly_threshold_amount,
          last_approval_date, expiry_date, approval_reference, is_active, notes
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE, $9)
        RETURNING id`,
        [
          vendor_name,
          match_pattern,
          supplier_code,
          gl_code,
          monthly_threshold_amount,
          last_approval_date,
          expiry_date,
          approval_reference,
          notes,
        ]
      );
      return res.json({ status: "success", id: rows[0].id, message: "Vendor added successfully." });
    }

    const newVendor = {
      id: state.nextIds.approved_vendors++,
      vendor_name,
      match_pattern,
      supplier_code,
      gl_code,
      monthly_threshold_amount,
      last_approval_date,
      expiry_date,
      approval_reference,
      is_active: true,
      notes,
      created_at: new Date().toISOString(),
    };
    state.approved_vendors.push(newVendor);
    return res.json({ status: "success", id: newVendor.id, message: "Vendor added successfully." });
  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

router.post("/api/approved_vendors/:vendorId/edit", upload.none(), async (req, res) => {
  try {
    const vendorId = Number(req.params.vendorId);
    const data = req.body || {};
    const vendor_name = (data.vendor_name || "").trim();
    const match_pattern = (data.match_pattern || "").trim() || vendor_name;
    const supplier_code = data.supplier_code ? String(data.supplier_code).trim().toUpperCase() : null;
    const gl_code = data.gl_code ? String(data.gl_code).trim() : null;
    const monthly_threshold_amount = Number.parseFloat(data.monthly_threshold_amount || "0") || 0;
    const last_approval_date = data.last_approval_date || "";
    const expiry_date = data.expiry_date || null;
    const approval_reference = data.approval_reference || null;
    const notes = data.notes || null;

    if (!vendor_name || !match_pattern || !last_approval_date) {
      return res.status(400).json({
        status: "error",
        message: "Vendor name, transaction description match pattern, and approval date are required.",
      });
    }

    if (hasDatabase()) {
      await query(
        `UPDATE public.approved_vendors
         SET vendor_name = $1, match_pattern = $2, supplier_code = $3, gl_code = $4,
             monthly_threshold_amount = $5, last_approval_date = $6, expiry_date = $7,
             approval_reference = $8, notes = $9
         WHERE id = $10`,
        [
          vendor_name,
          match_pattern,
          supplier_code,
          gl_code,
          monthly_threshold_amount,
          last_approval_date,
          expiry_date,
          approval_reference,
          notes,
          vendorId,
        ]
      );
      return res.json({ status: "success", message: "Vendor details updated successfully." });
    }

    const vendor = state.approved_vendors.find((v) => v.id === vendorId);
    if (!vendor) return res.status(404).json({ status: "error", message: "Vendor not found." });
    Object.assign(vendor, {
      vendor_name,
      match_pattern,
      supplier_code,
      gl_code,
      monthly_threshold_amount,
      last_approval_date,
      expiry_date,
      approval_reference,
      notes,
    });
    return res.json({ status: "success", message: "Vendor details updated successfully." });
  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

router.post("/api/approved_vendors/:vendorId/toggle", async (req, res) => {
  try {
    const vendorId = Number(req.params.vendorId);
    if (hasDatabase()) {
      const rows = await query(
        `UPDATE public.approved_vendors
         SET is_active = NOT is_active
         WHERE id = $1
         RETURNING is_active, vendor_name`,
        [vendorId]
      );
      const result = rows[0];
      if (!result) return res.status(404).json({ status: "error", message: "Vendor not found." });
      const statusStr = result.is_active ? "Activated" : "Suspended";
      return res.json({ status: "success", message: `Vendor '${result.vendor_name}' is now ${statusStr}.` });
    }

    const vendor = state.approved_vendors.find((v) => v.id === vendorId);
    if (!vendor) return res.status(404).json({ status: "error", message: "Vendor not found." });
    vendor.is_active = !vendor.is_active;
    const statusStr = vendor.is_active ? "Activated" : "Suspended";
    return res.json({ status: "success", message: `Vendor '${vendor.vendor_name}' is now ${statusStr}.` });
  } catch (err) {
    return res.status(500).json({ status: "error", message: err.message });
  }
});

export default router;
