import { Router } from "express";
import multer from "multer";
import { state, hasDatabase, query, formatDateInput } from "../db.js";

const router = Router();
const upload = multer({ storage: multer.memoryStorage() });

router.get("/minutes", async (req, res, next) => {
  try {
    const meetingType = req.query.type || "Finance";
    let meetings = [];

    if (hasDatabase()) {
      meetings = await query(
        `SELECT id, meeting_type, meeting_date, chairperson, attendees, apologies, notes_summary
         FROM meeting_minutes
         WHERE meeting_type = $1
         ORDER BY meeting_date DESC`,
        [meetingType]
      );
      const allActions = await query(
        `SELECT a.id, a.meeting_id, a.action_description, a.responsible_person,
                a.target_date, a.status, a.action_notes, m.meeting_date AS created_meeting_date, m.meeting_type
         FROM meeting_action_items a
         JOIN meeting_minutes m ON a.meeting_id = m.id
         WHERE m.meeting_type = $1
         ORDER BY a.target_date ASC`,
        [meetingType]
      );
      let allAttachments = [];
      try {
        allAttachments = await query("SELECT id, meeting_id, filename FROM meeting_attachments");
      } catch {
        allAttachments = [];
      }

      meetings = meetings.map((m) => {
        const mDateStr = formatDateInput(m.meeting_date);
        const attachments = allAttachments.filter((att) => att.meeting_id === m.id);
        const action_items = allActions
          .filter((act) => {
            if (act.status !== "Completed") return true;
            return formatDateInput(act.created_meeting_date) >= mDateStr;
          })
          .map((act) => ({
            ...act,
            target_date: formatDateInput(act.target_date),
          }));
        return { ...m, meeting_date: mDateStr, attachments, action_items };
      });
    } else {
      meetings = state.meeting_minutes
        .filter((m) => m.meeting_type === meetingType)
        .sort((a, b) => String(b.meeting_date).localeCompare(String(a.meeting_date)))
        .map((m) => {
          const attachments = state.meeting_attachments
            .filter((att) => att.meeting_id === m.id)
            .map((att) => ({ id: att.id, meeting_id: att.meeting_id, filename: att.filename }));
          const action_items = state.meeting_action_items
            .filter((act) => {
              const parent = state.meeting_minutes.find((pm) => pm.id === act.meeting_id);
              if (!parent || parent.meeting_type !== meetingType) return false;
              if (act.status !== "Completed") return true;
              return String(parent.meeting_date) >= String(m.meeting_date);
            })
            .sort((a, b) => String(a.target_date || "").localeCompare(String(b.target_date || "")));
          return { ...m, attachments, action_items };
        });
    }

    res.render("minutes", { meetings, current_type: meetingType });
  } catch (err) {
    next(err);
  }
});

router.post("/minutes", upload.any(), async (req, res, next) => {
  try {
    const meetingType = req.body.meeting_type || "Finance";
    const meetingDate = req.body.meeting_date || new Date().toISOString().slice(0, 10);
    const descriptions = toArray(req.body["action_description[]"] || req.body.action_description);
    const responsibles = toArray(req.body["responsible_person[]"] || req.body.responsible_person);
    const targets = toArray(req.body["target_date[]"] || req.body.target_date);

    if (hasDatabase()) {
      const rows = await query(
        `INSERT INTO meeting_minutes (meeting_type, meeting_date, chairperson, attendees, apologies, notes_summary)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [
          meetingType,
          meetingDate,
          req.body.chairperson || "",
          req.body.attendees || "",
          req.body.apologies || "",
          req.body.notes_summary || "",
        ]
      );
      const meetingId = rows[0].id;

      for (const file of req.files || []) {
        if (file?.originalname) {
          const hex = "\\x" + file.buffer.toString("hex");
          await query(
            "INSERT INTO meeting_attachments (meeting_id, filename, file_data) VALUES ($1, $2, $3::bytea)",
            [meetingId, file.originalname, hex]
          );
        }
      }

      for (let i = 0; i < descriptions.length; i++) {
        const desc = String(descriptions[i] || "").trim();
        if (!desc) continue;
        await query(
          `INSERT INTO meeting_action_items (meeting_id, action_description, responsible_person, target_date, status)
           VALUES ($1, $2, $3, $4, 'Pending')`,
          [meetingId, desc, responsibles[i] || "", targets[i] || meetingDate]
        );
      }
    } else {
      const meetingId = state.nextIds.meeting_minutes++;
      state.meeting_minutes.push({
        id: meetingId,
        meeting_type: meetingType,
        meeting_date: meetingDate,
        chairperson: req.body.chairperson || "",
        attendees: req.body.attendees || "",
        apologies: req.body.apologies || "",
        notes_summary: req.body.notes_summary || "",
      });
      for (const file of req.files || []) {
        if (file?.originalname) {
          state.meeting_attachments.push({
            id: state.nextIds.meeting_attachments++,
            meeting_id: meetingId,
            filename: file.originalname,
            mimetype: file.mimetype || "application/octet-stream",
            file_data: file.buffer,
          });
        }
      }
      for (let i = 0; i < descriptions.length; i++) {
        const desc = String(descriptions[i] || "").trim();
        if (!desc) continue;
        state.meeting_action_items.push({
          id: state.nextIds.meeting_action_items++,
          meeting_id: meetingId,
          action_description: desc,
          responsible_person: responsibles[i] || "",
          target_date: targets[i] || meetingDate,
          status: "Pending",
          action_notes: "",
        });
      }
    }
    res.redirect(`/minutes?type=${encodeURIComponent(meetingType)}`);
  } catch (err) {
    next(err);
  }
});

router.post("/update_meeting_minutes", upload.any(), async (req, res, next) => {
  try {
    const meetingId = Number(req.body.meeting_id);
    const meetingType = req.body.meeting_type || "Finance";
    const meetingDate = req.body.meeting_date;
    const deleteAttIds = toArray(req.body["delete_attachment_id[]"] || req.body.delete_attachment_id)
      .map(Number)
      .filter((n) => !Number.isNaN(n));
    const deleteActIds = toArray(req.body["delete_action_id[]"] || req.body.delete_action_id)
      .map(Number)
      .filter((n) => !Number.isNaN(n));
    const actionIds = toArray(req.body["existing_action_id[]"] || req.body.existing_action_id);
    const descriptions = toArray(req.body["existing_action_description[]"] || req.body.existing_action_description);
    const responsibles = toArray(req.body["existing_responsible_person[]"] || req.body.existing_responsible_person);
    const targets = toArray(req.body["existing_target_date[]"] || req.body.existing_target_date);

    if (hasDatabase()) {
      await query(
        `UPDATE meeting_minutes
         SET meeting_type = $1, meeting_date = $2, chairperson = $3,
             attendees = $4, apologies = $5, notes_summary = $6
         WHERE id = $7`,
        [
          meetingType,
          meetingDate,
          req.body.chairperson || "",
          req.body.attendees || "",
          req.body.apologies || "",
          req.body.notes_summary || "",
          meetingId,
        ]
      );
      for (const attId of deleteAttIds) {
        await query("DELETE FROM meeting_attachments WHERE id = $1", [attId]);
      }
      for (const file of req.files || []) {
        if (file?.originalname) {
          const hex = "\\x" + file.buffer.toString("hex");
          await query(
            "INSERT INTO meeting_attachments (meeting_id, filename, file_data) VALUES ($1, $2, $3::bytea)",
            [meetingId, file.originalname, hex]
          );
        }
      }
      for (const actId of deleteActIds) {
        await query("DELETE FROM meeting_action_items WHERE id = $1", [actId]);
      }
      for (let i = 0; i < descriptions.length; i++) {
        const actId = actionIds[i] ? Number(actionIds[i]) : null;
        const desc = descriptions[i] || "";
        const resp = responsibles[i] || "";
        const target = targets[i] || meetingDate || new Date().toISOString().slice(0, 10);
        if (actId) {
          await query(
            `UPDATE meeting_action_items
             SET action_description = $1, responsible_person = $2, target_date = $3
             WHERE id = $4`,
            [desc, resp, target, actId]
          );
        } else if (desc.trim()) {
          await query(
            `INSERT INTO meeting_action_items (meeting_id, action_description, responsible_person, target_date, status)
             VALUES ($1, $2, $3, $4, 'Pending')`,
            [meetingId, desc.trim(), resp, target]
          );
        }
      }
    } else {
      const meeting = state.meeting_minutes.find((m) => m.id === meetingId);
      if (meeting) {
        meeting.meeting_type = meetingType;
        meeting.meeting_date = meetingDate || meeting.meeting_date;
        meeting.chairperson = req.body.chairperson ?? meeting.chairperson;
        meeting.attendees = req.body.attendees ?? meeting.attendees;
        meeting.apologies = req.body.apologies ?? "";
        meeting.notes_summary = req.body.notes_summary ?? meeting.notes_summary;
      }
    }
    res.redirect(`/minutes?type=${encodeURIComponent(meetingType)}`);
  } catch (err) {
    next(err);
  }
});

router.get("/download_attachment/:attachmentId", async (req, res, next) => {
  try {
    const attId = Number(req.params.attachmentId);
    let att = null;
    if (hasDatabase()) {
      const rows = await query(
        "SELECT filename, file_data FROM meeting_attachments WHERE id = $1",
        [attId]
      );
      att = rows[0] || null;
    } else {
      att = state.meeting_attachments.find((a) => a.id === attId) || null;
    }
    if (!att || !att.file_data) return res.status(404).send("File not found");
    const buf = Buffer.isBuffer(att.file_data)
      ? att.file_data
      : typeof att.file_data === "string" && att.file_data.startsWith("\\x")
        ? Buffer.from(att.file_data.slice(2), "hex")
        : Buffer.from(att.file_data);
    res.setHeader("Content-Type", att.mimetype || "application/octet-stream");
    res.setHeader("Content-Disposition", `inline; filename="${att.filename}"`);
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

router.post("/delete_meeting", async (req, res, next) => {
  try {
    const meetingId = Number(req.body.meeting_id);
    const meetingType = req.body.meeting_type || "Finance";
    if (hasDatabase()) {
      await query("DELETE FROM meeting_action_items WHERE meeting_id = $1", [meetingId]);
      await query("DELETE FROM meeting_attachments WHERE meeting_id = $1", [meetingId]);
      await query("DELETE FROM meeting_minutes WHERE id = $1", [meetingId]);
    } else {
      state.meeting_action_items = state.meeting_action_items.filter((a) => a.meeting_id !== meetingId);
      state.meeting_attachments = state.meeting_attachments.filter((a) => a.meeting_id !== meetingId);
      state.meeting_minutes = state.meeting_minutes.filter((m) => m.id !== meetingId);
    }
    res.redirect(`/minutes?type=${encodeURIComponent(meetingType)}`);
  } catch (err) {
    next(err);
  }
});

router.post("/update_action_item", async (req, res, next) => {
  try {
    const actId = Number(req.body.action_id);
    const targetDate = req.body.target_date && String(req.body.target_date).trim() ? req.body.target_date : null;
    if (hasDatabase()) {
      await query(
        `UPDATE meeting_action_items
         SET action_description = $1, responsible_person = $2, target_date = $3,
             status = $4, action_notes = $5
         WHERE id = $6`,
        [
          req.body.action_description || "",
          req.body.responsible_person || "",
          targetDate,
          req.body.status || "Pending",
          req.body.action_notes || "",
          actId,
        ]
      );
    } else {
      const act = state.meeting_action_items.find((a) => a.id === actId);
      if (act) {
        act.action_description = req.body.action_description ?? act.action_description;
        act.responsible_person = req.body.responsible_person ?? act.responsible_person;
        act.target_date = targetDate;
        act.status = req.body.status || act.status;
        act.action_notes = req.body.action_notes ?? "";
      }
    }
    res.redirect("/minutes");
  } catch (err) {
    next(err);
  }
});

router.post("/delete_action_item", async (req, res, next) => {
  try {
    const actId = Number(req.body.action_id);
    if (hasDatabase()) {
      await query("DELETE FROM meeting_action_items WHERE id = $1", [actId]);
    } else {
      state.meeting_action_items = state.meeting_action_items.filter((a) => a.id !== actId);
    }
    res.redirect("/minutes");
  } catch (err) {
    next(err);
  }
});

function toArray(val) {
  if (val == null) return [];
  return Array.isArray(val) ? val : [val];
}

export default router;
