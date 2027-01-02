import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import session from "express-session";

import { SESSION_SECRET, verifyAuthToken } from "./auth_token.js";
import { hasDatabase } from "./db.js";
import { ensureDecToNovReconciled } from "./services/reconcile_period.js";
import coreRouter from "./routes/core.js";
import poRouter from "./routes/po.js";
import projectsRouter from "./routes/projects.js";
import meetingsRouter from "./routes/meetings.js";
import expenditureRouter from "./routes/expenditure.js";
import vendorsRouter from "./routes/vendors.js";
import analysisRouter from "./routes/analysis.js";
import reportIngestionRouter from "./routes/report_ingestion.js";
import workflowsRouter from "./routes/workflows.js";
import spendExplorerRouter from "./routes/spend_explorer.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 3000);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

function readCookie(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

app.use(
  session({
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    proxy: true,
    cookie: {
      httpOnly: true,
      sameSite: "auto",
      secure: "auto",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  })
);

app.use((req, res, next) => {
  if (!req.session?.user_id) {
    const raw = readCookie(req, "cathkin_auth");
    const verified = verifyAuthToken(raw);
    if (verified) {
      req.session.user_id = verified.user_id;
      req.session.user_email = verified.user_email || "";
    }
  }
  next();
});

app.use("/static", express.static(path.join(__dirname, "static")));

// Auth guard mirroring Flask's @app.before_request
app.use((req, res, next) => {
  const openPaths = ["/login", "/logout", "/health"];
  if (
    openPaths.includes(req.path) ||
    req.path.startsWith("/static/") ||
    req.session?.user_id
  ) {
    return next();
  }
  if (req.path.startsWith("/api/") || (req.headers.accept || "").includes("application/json")) {
    return res.status(401).json({
      error: "Your session has expired. Please log in again.",
      loginRequired: true,
    });
  }
  const nextParam = encodeURIComponent(req.originalUrl || "/");
  return res.redirect(`/login?next=${nextParam}`);
});

app.get("/health", (req, res) => res.json({ status: "ok", databaseConfigured: hasDatabase() }));

app.use(coreRouter);
app.use(poRouter);
app.use(projectsRouter);
app.use(meetingsRouter);
app.use(expenditureRouter);
app.use(vendorsRouter);
app.use(analysisRouter);
app.use(reportIngestionRouter);
app.use(workflowsRouter);
app.use(spendExplorerRouter);

app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.path}` });
  }
  res.status(404).send("Not Found");
});

app.use((err, req, res, next) => {
  console.error("[Server Error]", err);
  if (req.path.startsWith("/api/")) {
    return res.status(500).json({ error: err.message || "Internal Server Error" });
  }
  res.status(500).send("Internal Server Error");
});

if (!process.env.VERCEL) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(
      `Cathkin Estates Financial Controls Engine running on http://0.0.0.0:${PORT} (${hasDatabase() ? "Neon HTTPS DB mode" : "In-memory fallback mode"})`
    );
    ensureDecToNovReconciled();
  });
}

export default app;
