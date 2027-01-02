const SHORT_MONTHS = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];

export function parseMonthCodeToDate(monthCode) {
  const m = String(monthCode || "").trim().toLowerCase().match(/^([a-z]{3})_(\d{4})$/);
  if (!m) return null;
  const idx = SHORT_MONTHS.indexOf(m[1]);
  const year = Number(m[2]);
  if (idx === -1 || !Number.isInteger(year)) return null;
  return `${year}-${String(idx + 1).padStart(2, "0")}-01`;
}

export function dateToMonthCode(rawDate) {
  if (!rawDate) return null;
  const dt = new Date(rawDate);
  if (Number.isNaN(dt.getTime())) return null;
  return `${SHORT_MONTHS[dt.getUTCMonth()]}_${dt.getUTCFullYear()}`;
}

export function compareMonthCodes(a, b) {
  const da = parseMonthCodeToDate(a);
  const db = parseMonthCodeToDate(b);
  if (!da && !db) return 0;
  if (!da) return -1;
  if (!db) return 1;
  return da.localeCompare(db);
}

export function isGenericReportUrl(url) {
  const s = String(url || "").trim();
  if (!s) return true;
  if (/^https?:\/\/app\.weconnectu\.co\.za\/?(?:#.*)?$/i.test(s)) return true;
  return false;
}

export function buildFallbackReportUrl(monthCode) {
  const safe = /^[a-z]{3}_\d{4}$/.test(String(monthCode || "")) ? monthCode : "latest";
  return `https://app.weconnectu.co.za#${safe}`;
}

let snapshotInitPromise = null;

async function runEnsureMonthlySnapshotsTable(queryFn) {
  await queryFn(`
    CREATE TABLE IF NOT EXISTS public.monthly_budget_snapshots (
      id SERIAL PRIMARY KEY,
      month_code VARCHAR(16) NOT NULL,
      report_month DATE NOT NULL,
      gl_code VARCHAR(32) NOT NULL,
      description TEXT,
      month_actual NUMERIC(14,2) DEFAULT 0,
      ytd NUMERIC(14,2) DEFAULT 0,
      budget_ytd NUMERIC(14,2) DEFAULT 0,
      variance NUMERIC(14,2) DEFAULT 0,
      total_budget NUMERIC(14,2) DEFAULT 0,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT uq_monthly_budget_snapshots_month_gl UNIQUE (month_code, gl_code)
    )
  `);

  await queryFn(`
    CREATE INDEX IF NOT EXISTS idx_monthly_budget_snapshots_month
      ON public.monthly_budget_snapshots (month_code)
  `);

  const countRows = await queryFn(
    `SELECT COUNT(*)::int AS cnt FROM public.monthly_budget_snapshots`
  );
  const existingCount = Number(countRows[0]?.cnt || 0);
  if (existingCount > 0) {
    return { initialized: true, seededMonth: null };
  }

  // Seed only the latest logged month from live master_budget so historical months do not inherit latest YTD
  let targetMonthCode = null;
  let targetReportDate = null;

  try {
    const latestLogs = await queryFn(`
      SELECT report_month
      FROM public.weconnectu_report_logs
      WHERE report_month IS NOT NULL
      ORDER BY report_month DESC
      LIMIT 1
    `);
    if (latestLogs[0]?.report_month) {
      targetMonthCode = dateToMonthCode(latestLogs[0].report_month);
      targetReportDate = parseMonthCodeToDate(targetMonthCode);
    }
  } catch (err) {
    console.warn("[Monthly Snapshots] Could not read weconnectu_report_logs for seed:", err.message);
  }

  const colRows = await queryFn(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'master_budget'
  `);
  const monthCols = colRows
    .map((c) => c.column_name)
    .filter((name) => /^[a-z]{3}_\d{4}$/.test(name))
    .sort(compareMonthCodes);

  if (!targetMonthCode && monthCols.length > 0) {
    targetMonthCode = monthCols[monthCols.length - 1];
    targetReportDate = parseMonthCodeToDate(targetMonthCode);
  }

  if (targetMonthCode && targetReportDate) {
    const hasMonthCol = monthCols.includes(targetMonthCode);
    const monthExpr = hasMonthCol ? `COALESCE("${targetMonthCode}", 0)::numeric` : `0::numeric`;

    await queryFn(
      `INSERT INTO public.monthly_budget_snapshots
         (month_code, report_month, gl_code, description, month_actual, ytd, budget_ytd, variance, total_budget)
       SELECT $1, $2::date, gl_code, description,
              ${monthExpr},
              COALESCE(ytd, 0)::numeric,
              COALESCE(budget_ytd, 0)::numeric,
              COALESCE(variance, 0)::numeric,
              COALESCE(total_budget, 0)::numeric
       FROM public.master_budget
       WHERE gl_code IS NOT NULL AND TRIM(gl_code) <> ''
       ON CONFLICT (month_code, gl_code) DO NOTHING`,
      [targetMonthCode, targetReportDate]
    );
    return { initialized: true, seededMonth: targetMonthCode };
  }

  return { initialized: true, seededMonth: null };
}

export function ensureMonthlySnapshotsTable(queryFn) {
  if (!snapshotInitPromise) {
    snapshotInitPromise = runEnsureMonthlySnapshotsTable(queryFn).catch((err) => {
      snapshotInitPromise = null;
      throw err;
    });
  }
  return snapshotInitPromise;
}

export async function getLatestLoggedPeriod(queryFn) {
  const rows = await queryFn(`
    SELECT report_month
    FROM public.weconnectu_report_logs
    WHERE report_month IS NOT NULL
    ORDER BY report_month DESC
    LIMIT 1
  `);
  if (!rows[0]?.report_month) return null;
  const monthCode = dateToMonthCode(rows[0].report_month);
  const reportMonthDate = parseMonthCodeToDate(monthCode);
  if (!monthCode || !reportMonthDate) return null;
  return { monthCode, reportMonthDate };
}

export function deduplicateBudgetRows(budgetRows) {
  const byGl = new Map();
  for (const row of budgetRows || []) {
    const glCode = String(row?.gl_code || "").trim();
    if (!glCode) continue;
    byGl.set(glCode, {
      gl_code: glCode,
      description: String(row?.description || "").trim(),
      month_actual: Number(Number(row?.month_actual || 0).toFixed(2)),
      ytd: Number(Number(row?.ytd || 0).toFixed(2)),
      budget_ytd: Number(Number(row?.budget_ytd || 0).toFixed(2)),
      variance: Number(Number(row?.variance || 0).toFixed(2)),
      total_budget: Number(Number(row?.total_budget || 0).toFixed(2)),
    });
  }
  return Array.from(byGl.values());
}

export async function upsertMonthlySnapshots(queryFn, { monthCol, reportMonthDate, budgetRows }) {
  if (!/^[a-z]{3}_\d{4}$/.test(String(monthCol || ""))) {
    throw new Error(`Invalid monthCol for snapshot upsert: ${monthCol}`);
  }
  const safeReportDate = reportMonthDate || parseMonthCodeToDate(monthCol);
  if (!safeReportDate) {
    throw new Error(`Invalid reportMonthDate for snapshot upsert: ${reportMonthDate}`);
  }

  await ensureMonthlySnapshotsTable(queryFn);

  const uniqueRows = deduplicateBudgetRows(budgetRows);
  if (uniqueRows.length === 0) return 0;

  const CHUNK_SIZE = 50;
  let upserted = 0;

  for (let i = 0; i < uniqueRows.length; i += CHUNK_SIZE) {
    const chunk = uniqueRows.slice(i, i + CHUNK_SIZE);
    const params = [];
    const valueClauses = chunk.map((row, idx) => {
      const base = idx * 9;
      params.push(
        monthCol,
        safeReportDate,
        row.gl_code,
        row.description,
        row.month_actual,
        row.ytd,
        row.budget_ytd,
        row.variance,
        row.total_budget
      );
      return `($${base + 1}, $${base + 2}::date, $${base + 3}, $${base + 4}, $${base + 5}::numeric, $${base + 6}::numeric, $${base + 7}::numeric, $${base + 8}::numeric, $${base + 9}::numeric, NOW())`;
    });

    await queryFn(
      `INSERT INTO public.monthly_budget_snapshots
         (month_code, report_month, gl_code, description, month_actual, ytd, budget_ytd, variance, total_budget, updated_at)
       VALUES ${valueClauses.join(", ")}
       ON CONFLICT (month_code, gl_code) DO UPDATE SET
         report_month = EXCLUDED.report_month,
         description = COALESCE(NULLIF(EXCLUDED.description, ''), public.monthly_budget_snapshots.description),
         month_actual = EXCLUDED.month_actual,
         ytd = EXCLUDED.ytd,
         budget_ytd = EXCLUDED.budget_ytd,
         variance = EXCLUDED.variance,
         total_budget = CASE
           WHEN EXCLUDED.total_budget > 0::numeric THEN EXCLUDED.total_budget
           ELSE COALESCE(public.monthly_budget_snapshots.total_budget, 0::numeric)
         END,
         updated_at = NOW()`,
      params
    );
    upserted += chunk.length;
  }

  return upserted;
}
