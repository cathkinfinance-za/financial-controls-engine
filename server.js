import "dotenv/config";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import session from "express-session";

import { hasDatabase } from "./db.js";
import coreRouter from "./routes/core.js";
import poRouter from "./routes/po.js";
import projectsRouter from "./routes/projects.js";
import meetingsRouter from "./routes/meetings.js";
import expenditureRouter from "./routes/expenditure.js";
import vendorsRouter from "./routes/vendors.js";
import analysisRouter from "./routes/analysis.js";
import reportIngestionRouter from "./routes/report_ingestion.js";
import workflowsRouter from "./routes/workflows.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("trust proxy", 1);
const PORT = Number(process.env.PORT || 3000);

app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

app.use(
  session({
    secret: process.env.SESSION_SECRET || process.env.FLASK_SECRET_KEY || "cathkin-estates-dev-session",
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

app.use((req, res) => {
  res.status(404).send("Not Found");
});

app.use((err, req, res, next) => {
  console.error("[Server Error]", err);
  res.status(500).send("Internal Server Error");
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Cathkin Estates Financial Controls Engine running on http://0.0.0.0:${PORT} (${hasDatabase() ? "Neon HTTPS DB mode" : "In-memory fallback mode"})`
  );
});
