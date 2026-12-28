import fs from "fs";
import path from "path";
import { Router } from "express";
import { hasDatabase, query } from "../db.js";

const router = Router();

const WORKFLOWS_DIR = path.join(process.cwd(), ".github", "workflows");
const DEFAULT_REPO = process.env.GITHUB_REPOSITORY || "cathkinfinance-za/financial-controls-engine";

function getRepoSlug() {
  const raw = (process.env.GITHUB_REPOSITORY || DEFAULT_REPO).trim();
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw) ? raw : DEFAULT_REPO;
}

function getGithubHeaders() {
  const token = (process.env.GITHUB_TOKEN || "").trim();
  if (!token) return null;
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "Cathkin-Financial-Controls-Engine",
  };
}

function parseWorkflowYamlMetadata(filename, yamlContent) {
  const nameMatch = yamlContent.match(/^name:\s*(.+)$/m);
  const name = nameMatch ? nameMatch[1].replace(/^['"]|['"]$/g, "").trim() : filename;

  const hasDispatch = /^\s*workflow_dispatch\s*:/m.test(yamlContent);
  const hasRepoDispatch = /^\s*repository_dispatch\s*:/m.test(yamlContent);
  const cronMatches = [...yamlContent.matchAll(/cron:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);

  // Parse workflow_dispatch.inputs if present
  const inputs = [];
  const inputsBlockMatch = yamlContent.match(
    /workflow_dispatch:\s*\n\s+inputs:\s*\n([\s\S]*?)(?=\n\S|\njobs:|$)/
  );
  if (inputsBlockMatch) {
    const block = inputsBlockMatch[1];
    const inputNames = [...block.matchAll(/^\s{6}([A-Za-z0-9_-]+):\s*$/gm)];
    for (let i = 0; i < inputNames.length; i++) {
      const inputKey = inputNames[i][1];
      const start = inputNames[i].index;
      const end = i + 1 < inputNames.length ? inputNames[i + 1].index : block.length;
      const sub = block.slice(start, end);
      const descMatch = sub.match(/description:\s*['"]?(.+?)['"]?\s*$/m);
      const reqMatch = sub.match(/required:\s*(true|false)/i);
      inputs.push({
        name: inputKey,
        description: descMatch ? descMatch[1] : "",
        required: reqMatch ? reqMatch[1].toLowerCase() === "true" : false,
      });
    }
  }

  const secretsUsed = [...new Set([...yamlContent.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]))];

  return {
    filename,
    name,
    triggers: {
      workflow_dispatch: hasDispatch,
      repository_dispatch: hasRepoDispatch,
      schedules: cronMatches,
    },
    inputs,
    secretsUsed,
    yamlContent,
  };
}

function loadLocalWorkflows() {
  if (!fs.existsSync(WORKFLOWS_DIR)) return [];
  const files = fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort();

  return files.map((file) => {
    const content = fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8");
    return parseWorkflowYamlMetadata(file, content);
  });
}

async function fetchGithubJson(url, headers) {
  const res = await fetch(url, { headers });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, data: json, rawText: text };
}

async function loadWorkflowsWithGithubStatus() {
  const localWorkflows = loadLocalWorkflows();
  const repo = getRepoSlug();
  const headers = getGithubHeaders();

  if (!headers) {
    return {
      repo,
      tokenConfigured: false,
      githubError:
        "GITHUB_TOKEN is not configured in environment secrets. Add GITHUB_TOKEN to inspect live GitHub Actions runs and trigger dispatches.",
      workflows: localWorkflows.map((wf) => ({
        ...wf,
        githubId: null,
        state: "unknown",
        htmlUrl: `https://github.com/${repo}/actions/workflows/${wf.filename}`,
        latestRun: null,
        recentRuns: [],
      })),
    };
  }

  let githubError = null;
  const ghWorkflowMap = new Map();

  try {
    const wfList = await fetchGithubJson(
      `https://api.github.com/repos/${repo}/actions/workflows?per_page=50`,
      headers
    );
    if (!wfList.ok) {
      githubError =
        wfList.data?.message || `GitHub API returned HTTP ${wfList.status} when listing workflows.`;
    } else {
      for (const gw of wfList.data?.workflows || []) {
        const base = path.basename(gw.path || "");
        if (base) ghWorkflowMap.set(base, gw);
      }
    }
  } catch (err) {
    githubError = `Failed to reach GitHub API: ${err.message}`;
  }

  const enriched = await Promise.all(
    localWorkflows.map(async (wf) => {
      const ghMeta = ghWorkflowMap.get(wf.filename) || null;
      let recentRuns = [];
      let runError = null;

      if (!githubError) {
        try {
          const runsResp = await fetchGithubJson(
            `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(
              wf.filename
            )}/runs?per_page=8`,
            headers
          );
          if (runsResp.ok && Array.isArray(runsResp.data?.workflow_runs)) {
            recentRuns = runsResp.data.workflow_runs.map((r) => ({
              id: r.id,
              run_number: r.run_number,
              name: r.display_title || r.name,
              status: r.status,
              conclusion: r.conclusion,
              event: r.event,
              head_branch: r.head_branch,
              actor: r.triggering_actor?.login || r.actor?.login || "",
              created_at: r.created_at,
              updated_at: r.updated_at,
              html_url: r.html_url,
            }));
          } else if (!runsResp.ok) {
            runError = runsResp.data?.message || `HTTP ${runsResp.status}`;
          }
        } catch (err) {
          runError = err.message;
        }
      }

      return {
        ...wf,
        githubId: ghMeta?.id || null,
        state: ghMeta?.state || "unknown",
        htmlUrl: ghMeta?.html_url || `https://github.com/${repo}/actions/workflows/${wf.filename}`,
        latestRun: recentRuns[0] || null,
        recentRuns,
        runError,
      };
    })
  );

  return {
    repo,
    tokenConfigured: true,
    githubError,
    workflows: enriched,
  };
}

async function getRecentAutomationLogs() {
  if (!hasDatabase()) return [];
  try {
    return await query(
      `SELECT id, timestamp, process_name, message
       FROM public.automation_logs
       ORDER BY timestamp DESC
       LIMIT 25`
    );
  } catch (err) {
    console.warn("Could not query automation_logs:", err.message);
    return [];
  }
}

router.get("/workflows", async (req, res, next) => {
  try {
    const [wfState, automationLogs] = await Promise.all([
      loadWorkflowsWithGithubStatus(),
      getRecentAutomationLogs(),
    ]);
    res.render("workflows", {
      ...wfState,
      automationLogs,
    });
  } catch (err) {
    next(err);
  }
});

router.get("/api/workflows", async (req, res) => {
  try {
    const [wfState, automationLogs] = await Promise.all([
      loadWorkflowsWithGithubStatus(),
      getRecentAutomationLogs(),
    ]);
    return res.json({ ...wfState, automationLogs });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/api/workflows/:filename/runs", async (req, res) => {
  const filename = path.basename(req.params.filename || "");
  const localWorkflows = loadLocalWorkflows();
  if (!localWorkflows.some((w) => w.filename === filename)) {
    return res.status(404).json({ error: "Workflow file not found." });
  }

  const headers = getGithubHeaders();
  if (!headers) {
    return res.status(400).json({ error: "GITHUB_TOKEN is not configured." });
  }

  const repo = getRepoSlug();
  try {
    const resp = await fetchGithubJson(
      `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(
        filename
      )}/runs?per_page=15`,
      headers
    );
    if (!resp.ok) {
      return res
        .status(resp.status)
        .json({ error: resp.data?.message || `GitHub API returned HTTP ${resp.status}` });
    }
    const runs = (resp.data?.workflow_runs || []).map((r) => ({
      id: r.id,
      run_number: r.run_number,
      name: r.display_title || r.name,
      status: r.status,
      conclusion: r.conclusion,
      event: r.event,
      head_branch: r.head_branch,
      actor: r.triggering_actor?.login || r.actor?.login || "",
      created_at: r.created_at,
      updated_at: r.updated_at,
      html_url: r.html_url,
    }));
    return res.json({ runs });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.get("/api/workflows/runs/:runId/jobs", async (req, res) => {
  const runId = String(req.params.runId || "").trim();
  if (!/^\d+$/.test(runId)) {
    return res.status(400).json({ error: "Invalid run ID." });
  }

  const headers = getGithubHeaders();
  if (!headers) {
    return res.status(400).json({ error: "GITHUB_TOKEN is not configured." });
  }

  const repo = getRepoSlug();
  try {
    const resp = await fetchGithubJson(
      `https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs`,
      headers
    );
    if (!resp.ok) {
      return res
        .status(resp.status)
        .json({ error: resp.data?.message || `GitHub API returned HTTP ${resp.status}` });
    }

    const jobs = (resp.data?.jobs || []).map((j) => ({
      id: j.id,
      name: j.name,
      status: j.status,
      conclusion: j.conclusion,
      started_at: j.started_at,
      completed_at: j.completed_at,
      html_url: j.html_url,
      steps: (j.steps || []).map((s) => ({
        number: s.number,
        name: s.name,
        status: s.status,
        conclusion: s.conclusion,
        started_at: s.started_at,
        completed_at: s.completed_at,
      })),
    }));

    return res.json({ jobs });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post("/api/workflows/:filename/dispatch", async (req, res) => {
  const filename = path.basename(req.params.filename || "");
  const localWorkflows = loadLocalWorkflows();
  const wf = localWorkflows.find((w) => w.filename === filename);
  if (!wf) {
    return res.status(404).json({ error: "Workflow file not found." });
  }
  if (!wf.triggers.workflow_dispatch) {
    return res.status(400).json({
      error: `${filename} does not have a workflow_dispatch trigger configured.`,
    });
  }

  const headers = getGithubHeaders();
  if (!headers) {
    return res.status(400).json({
      error: "GITHUB_TOKEN is not set in environment secrets. Add GITHUB_TOKEN to trigger workflows.",
    });
  }

  const repo = getRepoSlug();

  try {
    let ref = typeof req.body?.ref === "string" ? req.body.ref.trim() : "";
    if (!ref) {
      const repoResp = await fetchGithubJson(`https://api.github.com/repos/${repo}`, headers);
      ref = repoResp.ok && repoResp.data?.default_branch ? repoResp.data.default_branch : "main";
    }

    const sanitizedInputs = {};
    const incomingInputs = req.body?.inputs && typeof req.body.inputs === "object" ? req.body.inputs : {};
    for (const def of wf.inputs) {
      const val = incomingInputs[def.name];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        sanitizedInputs[def.name] = String(val).trim();
      }
    }

    const payload =
      Object.keys(sanitizedInputs).length > 0
        ? { ref, inputs: sanitizedInputs }
        : { ref };

    const dispatchRes = await fetch(
      `https://api.github.com/repos/${repo}/actions/workflows/${encodeURIComponent(
        filename
      )}/dispatches`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      }
    );

    if (!dispatchRes.ok) {
      const errText = await dispatchRes.text().catch(() => "");
      let msg = `GitHub dispatch failed (HTTP ${dispatchRes.status})`;
      try {
        const parsed = JSON.parse(errText);
        if (parsed?.message) msg = parsed.message;
      } catch {}
      if (dispatchRes.status === 403 && /personal access token|not accessible/i.test(msg)) {
        msg = `GitHub rejected the token ("${msg}"). Update your GITHUB_TOKEN permissions for ${repo}: for a Fine-grained token, grant Repository "Actions: Read and write" (and "Contents: Read"); for a Classic token, enable the "workflow" scope.`;
      }
      return res.status(dispatchRes.status).json({ error: msg });
    }

    if (hasDatabase()) {
      try {
        await query(
          `INSERT INTO public.automation_logs (timestamp, process_name, message)
           VALUES (NOW(), $1, $2)`,
          [
            `github_dispatch:${filename}`,
            `Dispatched ${wf.name} (${filename}) on branch ${ref}${
              Object.keys(sanitizedInputs).length > 0
                ? ` with inputs ${JSON.stringify(sanitizedInputs)}`
                : ""
            }`,
          ]
        );
      } catch (logErr) {
        console.warn("automation_logs insert skipped:", logErr.message);
      }
    }

    return res.json({
      ok: true,
      message: `Triggered "${wf.name}" on branch "${ref}". Refresh runs in a few seconds to inspect progress.`,
    });
  } catch (err) {
    console.error("[Workflow Dispatch Error]", err);
    return res.status(500).json({ error: `Failed to dispatch workflow: ${err.message}` });
  }
});

export default router;
