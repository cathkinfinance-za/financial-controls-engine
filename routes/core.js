import crypto from "crypto";
import bcrypt from "bcryptjs";
import { Router } from "express";
import { state, formatZAR, hasDatabase, query } from "../db.js";
import { signAuthPayload } from "../auth_token.js";

const router = Router();

function safeTimingEqual(aBuf, bBuf) {
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || typeof storedHash !== "string" || !storedHash) {
    return false;
  }

  try {
    // 1. Plaintext match (legacy/simple approvers entries)
    if (storedHash === password) {
      return true;
    }

    // 2. Werkzeug scrypt: scrypt:N:r:p$salt$hex
    if (storedHash.startsWith("scrypt:")) {
      const parts = storedHash.split("$");
      if (parts.length !== 3) return false;
      const [, NStr, rStr, pStr] = parts[0].split(":");
      const salt = parts[1];
      const hashHex = parts[2];
      const N = Number(NStr) || 32768;
      const r = Number(rStr) || 8;
      const p = Number(pStr) || 1;
      const expected = Buffer.from(hashHex, "hex");
      if (!expected.length) return false;
      const derived = crypto.scryptSync(password, salt, expected.length, {
        N,
        r,
        p,
        maxmem: 128 * 1024 * 1024,
      });
      return safeTimingEqual(derived, expected);
    }

    // 3. Werkzeug pbkdf2: pbkdf2:sha256:600000$salt$hex
    if (storedHash.startsWith("pbkdf2:")) {
      const parts = storedHash.split("$");
      if (parts.length !== 3) return false;
      const methodParts = parts[0].split(":");
      const digest = methodParts[1] || "sha256";
      const iterations = Number(methodParts[2]) || 600000;
      const salt = parts[1];
      const hashHex = parts[2];
      const expected = Buffer.from(hashHex, "hex");
      if (!expected.length) return false;
      const derived = crypto.pbkdf2Sync(password, salt, iterations, expected.length, digest);
      return safeTimingEqual(derived, expected);
    }

    // 4. Bcrypt ($2a$, $2b$, $2y$)
    if (/^\$2[aby]\$/.test(storedHash)) {
      const normalized = storedHash.startsWith("$2y$")
        ? `$2b$${storedHash.slice(4)}`
        : storedHash;
      return bcrypt.compareSync(password, normalized);
    }

    // 5. Raw SHA-256 hex digest
    if (/^[a-f0-9]{64}$/i.test(storedHash)) {
      const derived = crypto.createHash("sha256").update(password, "utf8").digest();
      const expected = Buffer.from(storedHash, "hex");
      return safeTimingEqual(derived, expected);
    }
  } catch (err) {
    console.error("[Password Verification Error]", err.message);
  }

  return false;
}

router.get("/login", (req, res) => {
  const messages = req.session.flash ? [...req.session.flash] : [];
  req.session.flash = [];
  res.render("login", { messages, dbConnected: hasDatabase() });
});

router.post("/login", async (req, res) => {
  const email = (req.body.email || "").trim();
  const password = req.body.password || "";

  try {
    let candidates = [];
    if (hasDatabase()) {
      candidates = await query(
        `SELECT id, email, password_hash, role, "Name", "Surname"
         FROM approvers
         WHERE LOWER(TRIM(email)) = LOWER(TRIM($1))`,
        [email]
      );
    } else {
      candidates = state.approvers.filter(
        (u) => u.email.toLowerCase() === email.toLowerCase()
      );
    }

    const user = candidates.find((u) => verifyPassword(password, u.password_hash));

    if (user) {
      req.session.user_id = user.id;
      req.session.user_email = user.email;
      const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
      const token = signAuthPayload({
        user_id: user.id,
        user_email: user.email,
        exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
      });
      res.cookie("cathkin_auth", token, {
        httpOnly: true,
        sameSite: isHttps ? "none" : "lax",
        secure: isHttps,
        maxAge: 7 * 24 * 60 * 60 * 1000,
      });
      const rawNext = typeof req.query.next === "string" ? req.query.next : "/";
      const nextUrl = rawNext.startsWith("/") && !rawNext.startsWith("//") ? rawNext : "/";
      return req.session.save((saveErr) => {
        if (saveErr) {
          console.error("[Session Save Error]", saveErr);
          return res.render("login", {
            messages: ["Could not save login session. Please try again."],
            dbConnected: hasDatabase(),
          });
        }
        return res.redirect(nextUrl);
      });
    }

    return res.render("login", {
      messages: ["Invalid email or password"],
      dbConnected: hasDatabase(),
    });
  } catch (err) {
    console.error("[Login Error]", err);
    return res.render("login", {
      messages: [`Database login error: ${err.message}`],
      dbConnected: hasDatabase(),
    });
  }
});

router.get("/logout", (req, res) => {
  const isHttps = req.secure || req.headers["x-forwarded-proto"] === "https";
  res.clearCookie("cathkin_auth", {
    httpOnly: true,
    sameSite: isHttps ? "none" : "lax",
    secure: isHttps,
  });
  req.session.destroy(() => {
    res.redirect("/login");
  });
});

router.get("/", (req, res) => {
  res.render("dashboard");
});

router.get("/guide", async (req, res) => {
  let matrix_rows = [];
  try {
    if (hasDatabase()) {
      matrix_rows = await query(
        `SELECT id, matrix_category, description, min_value, max_value,
                reviewer_roles, quotes_required, approver_roles,
                applicable_controls, compliance_audit_requirement
         FROM approval_matrix
         ORDER BY id ASC`
      );
    } else {
      matrix_rows = [...state.approval_matrix].sort((a, b) => a.id - b.id);
    }
  } catch (err) {
    console.error("Database error on /guide:", err);
  }
  res.render("guide", { matrix_rows, formatZAR });
});

router.post("/update_authority_matrix", async (req, res, next) => {
  try {
    const deleteIds = toArray(req.body["delete_matrix_id[]"] || req.body.delete_matrix_id)
      .map((id) => Number(id))
      .filter((id) => !Number.isNaN(id));

    const existingIds = toArray(req.body["existing_matrix_id[]"] || req.body.existing_matrix_id);
    const existingCats = toArray(req.body["existing_matrix_category[]"] || req.body.existing_matrix_category);
    const existingDescs = toArray(req.body["existing_description[]"] || req.body.existing_description);
    const existingMins = toArray(req.body["existing_min_value[]"] || req.body.existing_min_value);
    const existingMaxs = toArray(req.body["existing_max_value[]"] || req.body.existing_max_value);
    const existingRevs = toArray(req.body["existing_reviewer_roles[]"] || req.body.existing_reviewer_roles);
    const existingQuotes = toArray(req.body["existing_quotes_required[]"] || req.body.existing_quotes_required);
    const existingApps = toArray(req.body["existing_approver_roles[]"] || req.body.existing_approver_roles);
    const existingCtrls = toArray(req.body["existing_applicable_controls[]"] || req.body.existing_applicable_controls);
    const existingAudits = toArray(
      req.body["existing_compliance_audit_requirement[]"] || req.body.existing_compliance_audit_requirement
    );

    const newCats = toArray(req.body["new_matrix_category[]"] || req.body.new_matrix_category);
    const newDescs = toArray(req.body["new_description[]"] || req.body.new_description);
    const newMins = toArray(req.body["new_min_value[]"] || req.body.new_min_value);
    const newMaxs = toArray(req.body["new_max_value[]"] || req.body.new_max_value);
    const newRevs = toArray(req.body["new_reviewer_roles[]"] || req.body.new_reviewer_roles);
    const newQuotes = toArray(req.body["new_quotes_required[]"] || req.body.new_quotes_required);
    const newApps = toArray(req.body["new_approver_roles[]"] || req.body.new_approver_roles);
    const newCtrls = toArray(req.body["new_applicable_controls[]"] || req.body.new_applicable_controls);
    const newAudits = toArray(
      req.body["new_compliance_audit_requirement[]"] || req.body.new_compliance_audit_requirement
    );

    if (hasDatabase()) {
      for (const delId of deleteIds) {
        await query("DELETE FROM approval_matrix WHERE id = $1", [delId]);
      }
      for (let i = 0; i < existingIds.length; i++) {
        const id = Number(existingIds[i]);
        if (deleteIds.includes(id)) continue;
        await query(
          `UPDATE approval_matrix
           SET matrix_category = $1, description = $2, min_value = $3, max_value = $4,
               reviewer_roles = $5, quotes_required = $6, approver_roles = $7,
               applicable_controls = $8, compliance_audit_requirement = $9
           WHERE id = $10`,
          [
            existingCats[i] || "",
            existingDescs[i] || "",
            existingMins[i] !== "" && existingMins[i] != null ? Number(existingMins[i]) : null,
            existingMaxs[i] !== "" && existingMaxs[i] != null ? Number(existingMaxs[i]) : null,
            existingRevs[i] || "",
            existingQuotes[i] ?? "",
            existingApps[i] || "",
            existingCtrls[i] || "",
            existingAudits[i] || "",
            id,
          ]
        );
      }
      for (let i = 0; i < newCats.length; i++) {
        if (!newCats[i] || !String(newCats[i]).trim()) continue;
        await query(
          `INSERT INTO approval_matrix
           (matrix_category, description, min_value, max_value, reviewer_roles, quotes_required,
            approver_roles, applicable_controls, compliance_audit_requirement)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            String(newCats[i]).trim(),
            newDescs[i] || "",
            newMins[i] !== "" && newMins[i] != null ? Number(newMins[i]) : 0,
            newMaxs[i] !== "" && newMaxs[i] != null ? Number(newMaxs[i]) : null,
            newRevs[i] || "",
            newQuotes[i] ?? "",
            newApps[i] || "",
            newCtrls[i] || "",
            newAudits[i] || "",
          ]
        );
      }
    } else {
      if (deleteIds.length > 0) {
        state.approval_matrix = state.approval_matrix.filter((r) => !deleteIds.includes(r.id));
      }
      for (let i = 0; i < existingIds.length; i++) {
        const id = Number(existingIds[i]);
        if (deleteIds.includes(id)) continue;
        const row = state.approval_matrix.find((r) => r.id === id);
        if (!row) continue;
        row.matrix_category = existingCats[i] ?? row.matrix_category;
        row.description = existingDescs[i] ?? "";
        row.min_value = existingMins[i] !== "" && existingMins[i] != null ? Number(existingMins[i]) : null;
        row.max_value = existingMaxs[i] !== "" && existingMaxs[i] != null ? Number(existingMaxs[i]) : null;
        row.reviewer_roles = existingRevs[i] ?? "";
        row.quotes_required = existingQuotes[i] !== "" && existingQuotes[i] != null ? Number(existingQuotes[i]) : 0;
        row.approver_roles = existingApps[i] ?? "";
        row.applicable_controls = existingCtrls[i] ?? "";
        row.compliance_audit_requirement = existingAudits[i] ?? "";
      }
      for (let i = 0; i < newCats.length; i++) {
        if (!newCats[i] || !String(newCats[i]).trim()) continue;
        state.approval_matrix.push({
          id: state.nextIds.approval_matrix++,
          matrix_category: String(newCats[i]).trim(),
          description: newDescs[i] || "",
          min_value: newMins[i] !== "" && newMins[i] != null ? Number(newMins[i]) : 0,
          max_value: newMaxs[i] !== "" && newMaxs[i] != null ? Number(newMaxs[i]) : null,
          reviewer_roles: newRevs[i] || "",
          quotes_required: newQuotes[i] !== "" && newQuotes[i] != null ? Number(newQuotes[i]) : 0,
          approver_roles: newApps[i] || "",
          applicable_controls: newCtrls[i] || "",
          compliance_audit_requirement: newAudits[i] || "",
          response_time_limit_days: 5,
          min_responses_required: 1,
        });
      }
    }
    res.redirect("/guide");
  } catch (err) {
    next(err);
  }
});

router.get("/legal_framework", (req, res) => {
  res.render("legal_framework");
});

router.get("/prompts", (req, res) => {
  res.render("prompts");
});

router.get("/api/prompts", async (req, res) => {
  const processName = req.query.process;
  try {
    if (hasDatabase()) {
      if (processName) {
        const rows = await query(
          `SELECT process, prompt_key, prompt_template, description, is_active, selected_model
           FROM system_prompts WHERE process = $1`,
          [processName]
        );
        const row = rows[0];
        if (!row) return res.status(404).json({ error: "Prompt not found" });
        return res.json(row);
      }
      const rows = await query("SELECT process FROM system_prompts ORDER BY process ASC");
      return res.json(rows.map((r) => r.process));
    }

    if (processName) {
      const row = state.system_prompts.find((p) => p.process === processName);
      if (!row) return res.status(404).json({ error: "Prompt not found" });
      return res.json({
        process: row.process,
        prompt_key: row.prompt_key,
        prompt_template: row.prompt_template,
        description: row.description,
        is_active: row.is_active,
        selected_model: row.selected_model,
      });
    }
    const processes = [...state.system_prompts]
      .sort((a, b) => a.process.localeCompare(b.process))
      .map((p) => p.process);
    return res.json(processes);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post("/api/prompts", async (req, res) => {
  const data = req.body;
  if (!data || !data.process) {
    return res.status(400).json({ error: "Invalid JSON payload" });
  }
  try {
    if (hasDatabase()) {
      await query(
        `UPDATE system_prompts
         SET prompt_template = $1, is_active = $2, selected_model = $3, updated_at = CURRENT_TIMESTAMP
         WHERE process = $4`,
        [data.prompt_template, Boolean(data.is_active), data.selected_model, data.process]
      );
      return res.json({ success: true, message: "Settings saved successfully" });
    }

    const row = state.system_prompts.find((p) => p.process === data.process);
    if (!row) return res.status(404).json({ error: "Prompt not found" });
    row.prompt_template = data.prompt_template ?? row.prompt_template;
    row.is_active = Boolean(data.is_active);
    row.selected_model = data.selected_model || row.selected_model;
    row.updated_at = new Date().toISOString();
    return res.json({ success: true, message: "Settings saved successfully" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/audit-log", async (req, res, next) => {
  try {
    let logs;
    if (hasDatabase()) {
      logs = await query(
        "SELECT * FROM workflow_control_log ORDER BY timestamp DESC LIMIT 100"
      );
    } else {
      logs = [...state.workflow_control_log]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .slice(0, 100);
    }
    res.render("audit_log", { logs });
  } catch (err) {
    next(err);
  }
});

function toArray(val) {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}

export default router;
