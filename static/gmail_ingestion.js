import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js";
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";

const GMAIL_READONLY_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

// Strictly in-memory OAuth access token cache (never stored in localStorage/sessionStorage)
let cachedAccessToken = null;
let isSigningIn = false;
let currentPreviewId = null;

function formatZAR(num) {
  const n = Number(num || 0);
  return n.toLocaleString("en-ZA", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

async function parseJsonSafe(resp) {
  const text = await resp.text();
  const loginRedirectUrl = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
  if (resp.redirected && resp.url && resp.url.includes("/login")) {
    window.location.href = loginRedirectUrl;
    throw new Error("Session expired. Redirecting to login...");
  }
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    const trimmed = String(text || "").trim();
    if (/<!doctype|<html/i.test(trimmed)) {
      if (/action=["']\/login["']|<title>[^<]*Login/i.test(trimmed)) {
        window.location.href = loginRedirectUrl;
        throw new Error("Session expired. Redirecting to login...");
      }
      const titleMatch = trimmed.match(/<title[^>]*>([^<]+)<\/title>/i);
      const hint = titleMatch ? titleMatch[1].trim() : "HTML response";
      throw new Error(
        `Received "${hint}" instead of JSON (HTTP ${resp.status}). Refresh the page and try again.`
      );
    }
    throw new Error(`Server returned an unexpected response (HTTP ${resp.status}).`);
  }
  if (resp.status === 401 && data?.loginRequired) {
    window.location.href = loginRedirectUrl;
    throw new Error(data.error || "Session expired. Redirecting to login...");
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function setStatus(type, message) {
  const el = document.getElementById("ingest-status");
  if (!el) return;
  if (!message) {
    el.style.display = "none";
    el.textContent = "";
    return;
  }
  el.style.display = "block";
  el.className = `alert ${type === "danger" ? "alert-danger" : "alert-info"}`;
  el.style.marginTop = "14px";
  el.style.marginBottom = "0";
  el.textContent = message;
}

function showTab(tabId) {
  document.querySelectorAll("[data-ingest-tab]").forEach((btn) => {
    const active = btn.getAttribute("data-ingest-tab") === tabId;
    btn.classList.toggle("active", active);
  });
  document.querySelectorAll("[data-ingest-panel]").forEach((panel) => {
    const active = panel.getAttribute("data-ingest-panel") === tabId;
    panel.style.display = active ? "block" : "none";
  });
}

function initFirebaseGmail() {
  const cfgScript = document.getElementById("firebase-config-data");
  const checkingBox = document.getElementById("gmail-checking-state");
  const signedOutBox = document.getElementById("gmail-signed-out-state");
  const signedInBox = document.getElementById("gmail-signed-in-state");
  const userEmailBadge = document.getElementById("gmail-user-email");
  const authNotice = document.getElementById("gmail-auth-notice");

  if (!cfgScript) return;
  let firebaseConfig = null;
  try {
    firebaseConfig = JSON.parse(cfgScript.textContent || "null");
  } catch {
    firebaseConfig = null;
  }

  if (!firebaseConfig || !firebaseConfig.apiKey) {
    if (checkingBox) checkingBox.style.display = "none";
    if (signedOutBox) signedOutBox.style.display = "block";
    if (authNotice) {
      authNotice.style.display = "block";
      authNotice.textContent = "Gmail integration is not configured yet. Use Paste URL or Upload File tabs.";
    }
    return;
  }

  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app);
  const provider = new GoogleAuthProvider();
  provider.addScope(GMAIL_READONLY_SCOPE);
  provider.setCustomParameters({
    login_hint: "cathkin.finance@gmail.com",
    prompt: "select_account",
  });

  function renderAuthState(user) {
    if (checkingBox) checkingBox.style.display = "none";
    if (user && cachedAccessToken) {
      if (signedOutBox) signedOutBox.style.display = "none";
      if (signedInBox) signedInBox.style.display = "block";
      if (userEmailBadge) userEmailBadge.textContent = user.email || "Connected Google Account";
    } else {
      if (signedInBox) signedInBox.style.display = "none";
      if (signedOutBox) signedOutBox.style.display = "block";
    }
  }

  onAuthStateChanged(auth, (user) => {
    if (!user) {
      cachedAccessToken = null;
      renderAuthState(null);
    } else if (cachedAccessToken) {
      renderAuthState(user);
    } else if (!isSigningIn) {
      cachedAccessToken = null;
      renderAuthState(null);
    }
  });

  const signInBtn = document.getElementById("gmail-signin-btn");
  if (signInBtn) {
    signInBtn.addEventListener("click", async () => {
      if (authNotice) {
        authNotice.style.display = "none";
        authNotice.textContent = "";
      }
      signInBtn.disabled = true;
      isSigningIn = true;
      try {
        const result = await signInWithPopup(auth, provider);
        const credential = GoogleAuthProvider.credentialFromResult(result);
        if (!credential?.accessToken) {
          throw new Error("Could not obtain Gmail read access token.");
        }
        cachedAccessToken = credential.accessToken;
        renderAuthState(result.user);
        await scanGmailMessages();
      } catch (err) {
        if (authNotice) {
          authNotice.style.display = "block";
          authNotice.textContent =
            err?.code === "auth/popup-blocked"
              ? "Sign-in pop-up was blocked by the browser. Please allow pop-ups and try again."
              : "Google sign-in was cancelled or failed. Please try again.";
        }
      } finally {
        isSigningIn = false;
        signInBtn.disabled = false;
      }
    });
  }

  const signOutBtn = document.getElementById("gmail-signout-btn");
  if (signOutBtn) {
    signOutBtn.addEventListener("click", async () => {
      cachedAccessToken = null;
      await auth.signOut();
      const resultsEl = document.getElementById("gmail-results-list");
      if (resultsEl) resultsEl.innerHTML = "";
      renderAuthState(null);
    });
  }

  const scanBtn = document.getElementById("gmail-scan-btn");
  if (scanBtn) {
    scanBtn.addEventListener("click", () => scanGmailMessages());
  }

  async function scanGmailMessages() {
    if (!cachedAccessToken) {
      renderAuthState(null);
      return;
    }
    const resultsEl = document.getElementById("gmail-results-list");
    const queryInput = document.getElementById("gmail-search-query");
    const scanButton = document.getElementById("gmail-scan-btn");
    if (scanButton) {
      scanButton.disabled = true;
      scanButton.textContent = "Scanning Gmail...";
    }
    if (resultsEl) {
      resultsEl.innerHTML =
        '<div style="padding:16px; color:var(--text-muted); font-size:13px;">Searching cathkin.finance@gmail.com for Community Report emails...</div>';
    }
    setStatus("", "");

    try {
      const resp = await fetch("/api/reports/gmail-scan", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${cachedAccessToken}`,
        },
        body: JSON.stringify({
          query: queryInput?.value?.trim() || "",
        }),
      });

      const data = await parseJsonSafe(resp);
      if (resp.status === 401) {
        cachedAccessToken = null;
        renderAuthState(null);
        if (authNotice) {
          authNotice.style.display = "block";
          authNotice.textContent =
            data.error || "Gmail session expired. Please sign in with Google again.";
        }
        return;
      }

      if (!resp.ok) {
        throw new Error(data.error || "Failed to scan Gmail.");
      }

      const msgs = data.messages || [];
      if (msgs.length === 0) {
        resultsEl.innerHTML =
          '<div style="padding:16px; background:#f8fafc; border:1px solid var(--border-color); border-radius:6px; font-size:13px; color:var(--text-muted);">No matching Community Report emails were found in Gmail. You can adjust the search query above or paste the report URL directly.</div>';
        return;
      }

      resultsEl.innerHTML = msgs
        .map((m) => {
          const hasUrl = Boolean(m.communityReportUrl);
          const periodMonthVal = m.period
            ? `${m.period.year}-${String(m.period.monthIndex + 1).padStart(2, "0")}`
            : "";
          return `
            <div style="border:1px solid var(--border-color); border-radius:6px; padding:12px 14px; background:#ffffff; margin-bottom:10px; display:flex; justify-content:space-between; align-items:flex-start; gap:12px; flex-wrap:wrap;">
              <div style="flex:1; min-width:240px;">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:4px;">
                  <strong style="font-size:13px; color:var(--text-main);">${escapeHtml(m.subject)}</strong>
                  ${
                    m.period?.monthLabel
                      ? `<span class="badge-pct">${escapeHtml(m.period.monthLabel)}</span>`
                      : ""
                  }
                  ${
                    hasUrl
                      ? '<span class="badge-compliance badge-compliant">Report Link Found</span>'
                      : '<span class="badge-compliance badge-flagged">No Report URL Detected</span>'
                  }
                </div>
                <div style="font-size:12px; color:var(--text-muted); margin-bottom:4px;">
                  ${escapeHtml(m.from)} • ${escapeHtml(m.date)}
                </div>
                <div style="font-size:12px; color:#334155;">${escapeHtml(m.snippet)}</div>
                ${
                  hasUrl
                    ? `<div style="font-size:11px; color:var(--accent-blue); margin-top:6px; word-break:break-all;">Community Report: ${escapeHtml(m.communityReportUrl)}</div>`
                    : ""
                }
              </div>
              <div style="display:flex; flex-direction:column; gap:6px; align-items:flex-end;">
                ${
                  hasUrl
                    ? `<button type="button" class="ingest-btn-primary gmail-extract-btn" data-url="${escapeHtml(
                        m.communityReportUrl
                      )}" data-month="${escapeHtml(periodMonthVal)}">Extract & Preview</button>
                      <button type="button" class="ingest-btn-secondary gmail-log-url-btn" data-url="${escapeHtml(
                        m.communityReportUrl
                      )}" data-month="${escapeHtml(periodMonthVal)}">Save Link Only</button>`
                    : `<button type="button" class="ingest-btn-secondary gmail-prefill-btn" data-snippet="${escapeHtml(
                        m.snippet
                      )}">Inspect in Paste Tab</button>`
                }
              </div>
            </div>
          `;
        })
        .join("");

      resultsEl.querySelectorAll(".gmail-extract-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const url = btn.getAttribute("data-url") || "";
          const month = btn.getAttribute("data-month") || "";
          runPreviewRequest({ reportUrl: url, targetMonth: month });
        });
      });

      resultsEl.querySelectorAll(".gmail-log-url-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const url = btn.getAttribute("data-url") || "";
          const month = btn.getAttribute("data-month") || "";
          btn.disabled = true;
          btn.textContent = "Saving Link...";
          setStatus("info", "Updating WeConnectU Source Report link...");
          try {
            const r = await fetch("/api/reports/log-url", {
              method: "POST",
              credentials: "same-origin",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
              },
              body: JSON.stringify({ reportUrl: url, targetMonth: month }),
            });
            const d = await parseJsonSafe(r);
            if (!r.ok) throw new Error(d.error || "Could not save report link.");
            window.location.href = d.redirectUrl || "/expenditure_expose";
          } catch (err) {
            setStatus("danger", err.message || "Could not save report link.");
            btn.disabled = false;
            btn.textContent = "Save Link Only";
          }
        });
      });

      resultsEl.querySelectorAll(".gmail-prefill-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const emailBox = document.getElementById("ingest-email-text");
          if (emailBox) emailBox.value = btn.getAttribute("data-snippet") || "";
          showTab("paste");
        });
      });
    } catch (err) {
      setStatus("danger", err.message || "Error scanning Gmail.");
      if (resultsEl) resultsEl.innerHTML = "";
    } finally {
      if (scanButton) {
        scanButton.disabled = false;
        scanButton.textContent = "Scan Gmail for Reports";
      }
    }
  }
}

async function runPreviewRequest({ reportUrl = "", emailText = "", targetMonth = "", file = null }) {
  setStatus("info", "Extracting Community Report data and validating budget & cashbook tables...");
  const previewContainer = document.getElementById("ingest-preview-card");
  if (previewContainer) previewContainer.style.display = "none";

  try {
    let resp;
    if (file) {
      const formData = new FormData();
      formData.append("reportFile", file);
      if (targetMonth) formData.append("targetMonth", targetMonth);
      if (reportUrl) formData.append("reportUrl", reportUrl);
      resp = await fetch("/api/reports/preview", {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        body: formData,
      });
    } else {
      resp = await fetch("/api/reports/preview", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ reportUrl, emailText, targetMonth }),
      });
    }

    const data = await parseJsonSafe(resp);
    if (!resp.ok) {
      if (data.requiresUploadFallback) {
        showTab("upload");
        const uploadMonthInput = document.getElementById("ingest-upload-month");
        if (uploadMonthInput && targetMonth && !uploadMonthInput.value) {
          uploadMonthInput.value = targetMonth;
        }
        const pasteUrlInput = document.getElementById("ingest-report-url");
        if (pasteUrlInput && (data.resolvedUrl || reportUrl)) {
          pasteUrlInput.value = data.resolvedUrl || reportUrl;
        }
        const fallbackUrlNote = document.getElementById("upload-fallback-hint");
        if (fallbackUrlNote && (data.resolvedUrl || reportUrl)) {
          const linkTarget = data.resolvedUrl || reportUrl;
          fallbackUrlNote.innerHTML = `Open <a href="${escapeHtml(
            linkTarget
          )}" target="_blank" rel="noopener noreferrer" style="color:var(--accent-blue); font-weight:600;">the Community Report link</a> in a new tab, save it as HTML or PDF, and upload it here.`;
          fallbackUrlNote.style.display = "block";
        }
      }
      throw new Error(data.error || "Could not extract report.");
    }

    currentPreviewId = data.previewId;
    renderPreviewCard(data);
    setStatus("", "");
  } catch (err) {
    setStatus("danger", err.message || "Preview extraction failed.");
  }
}

function renderPreviewCard(data) {
  const card = document.getElementById("ingest-preview-card");
  if (!card) return;

  const monthInput = document.getElementById("preview-target-month");
  const urlInput = document.getElementById("preview-report-url");
  const summaryEl = document.getElementById("preview-summary-metrics");
  const tablesEl = document.getElementById("preview-sample-tables");

  if (monthInput && data.period) {
    monthInput.value = `${data.period.year}-${String(data.period.monthIndex + 1).padStart(2, "0")}`;
  }
  if (urlInput) {
    urlInput.value = data.reportUrl || "";
  }

  if (summaryEl) {
    summaryEl.innerHTML = `
      <div class="kpi-card" style="padding:12px 14px;">
        <div class="kpi-label">Detected Period</div>
        <div class="kpi-value" style="font-size:16px;">${escapeHtml(data.period?.monthLabel || "")}</div>
        <div class="kpi-subtext">Column: ${escapeHtml(data.period?.monthKey || "")}</div>
      </div>
      <div class="kpi-card" style="padding:12px 14px;">
        <div class="kpi-label">Master Budget Lines</div>
        <div class="kpi-value" style="font-size:16px;">${data.counts.budgetTotal}</div>
        <div class="kpi-subtext">${data.counts.incomeCount} Income • ${data.counts.expenditureCount} Expense</div>
      </div>
      <div class="kpi-card" style="padding:12px 14px;">
        <div class="kpi-label">Cashbook Transactions</div>
        <div class="kpi-value" style="font-size:16px;">${data.counts.cashbookCount}</div>
        <div class="kpi-subtext">Feeds compliance audit view</div>
      </div>
      <div class="kpi-card" style="padding:12px 14px;">
        <div class="kpi-label">Extraction Method</div>
        <div class="kpi-value" style="font-size:14px;">${escapeHtml(data.parserMethod)}</div>
        <div class="kpi-subtext">Ready to commit</div>
      </div>
    `;
  }

  if (tablesEl) {
    const budgetHtml =
      data.sampleBudgetRows?.length > 0
        ? `
        <div style="margin-top:14px;">
          <div style="font-size:12px; font-weight:600; color:var(--text-muted); margin-bottom:6px;">
            SAMPLE MASTER BUDGET ROWS (Showing ${data.sampleBudgetRows.length} of ${data.counts.budgetTotal})
          </div>
          <div class="table-container" style="margin-bottom:12px;">
            <table>
              <thead>
                <tr>
                  <th>GL Code</th>
                  <th>Description</th>
                  <th class="text-right">Month Actual</th>
                  <th class="text-right">YTD Actual</th>
                  <th class="text-right">YTD Budget</th>
                </tr>
              </thead>
              <tbody>
                ${data.sampleBudgetRows
                  .map(
                    (r) => `
                  <tr>
                    <td><strong>${escapeHtml(r.gl_code)}</strong></td>
                    <td>${escapeHtml(r.description)}</td>
                    <td class="text-right">R ${formatZAR(r.month_actual)}</td>
                    <td class="text-right">R ${formatZAR(r.ytd)}</td>
                    <td class="text-right">R ${formatZAR(r.budget_ytd)}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`
        : "";

    const cashbookHtml =
      data.sampleCashbookRows?.length > 0
        ? `
        <div style="margin-top:10px;">
          <div style="font-size:12px; font-weight:600; color:var(--text-muted); margin-bottom:6px;">
            SAMPLE CASHBOOK TRANSACTIONS (Showing ${data.sampleCashbookRows.length} of ${data.counts.cashbookCount})
          </div>
          <div class="table-container" style="margin-bottom:0;">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Description</th>
                  <th>GL</th>
                  <th>Type</th>
                  <th class="text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                ${data.sampleCashbookRows
                  .map(
                    (r) => `
                  <tr>
                    <td>${escapeHtml(r.transaction_date)}</td>
                    <td>${escapeHtml(r.transaction_text)}</td>
                    <td><span class="badge-pct">${escapeHtml(r.gl_code || "-")}</span></td>
                    <td>${escapeHtml(r.transaction_type)}</td>
                    <td class="text-right">R ${formatZAR(r.amount)}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`
        : "";

    tablesEl.innerHTML = budgetHtml + cashbookHtml;
  }

  card.style.display = "block";
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function wireManualAndCommitHandlers() {
  document.querySelectorAll("[data-ingest-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      showTab(btn.getAttribute("data-ingest-tab"));
    });
  });

  const pasteBtn = document.getElementById("ingest-paste-submit");
  if (pasteBtn) {
    pasteBtn.addEventListener("click", () => {
      const reportUrl = document.getElementById("ingest-report-url")?.value?.trim() || "";
      const emailText = document.getElementById("ingest-email-text")?.value?.trim() || "";
      const targetMonth = document.getElementById("ingest-paste-month")?.value?.trim() || "";
      runPreviewRequest({ reportUrl, emailText, targetMonth });
    });
  }

  const uploadBtn = document.getElementById("ingest-upload-submit");
  if (uploadBtn) {
    uploadBtn.addEventListener("click", () => {
      const fileInput = document.getElementById("ingest-report-file");
      const file = fileInput?.files?.[0] || null;
      if (!file) {
        setStatus("danger", "Please select an HTML, CSV, or PDF file to upload.");
        return;
      }
      const targetMonth = document.getElementById("ingest-upload-month")?.value?.trim() || "";
      const reportUrl = document.getElementById("ingest-report-url")?.value?.trim() || "";
      runPreviewRequest({ file, targetMonth, reportUrl });
    });
  }

  const commitBtn = document.getElementById("preview-commit-btn");
  if (commitBtn) {
    commitBtn.addEventListener("click", async () => {
      if (!currentPreviewId) return;
      commitBtn.disabled = true;
      commitBtn.textContent = "Syncing to Database...";
      setStatus("info", "Writing report log, master budget, and cashbook allocations to Neon...");
      try {
        const targetMonth = document.getElementById("preview-target-month")?.value?.trim() || "";
        const reportUrl = document.getElementById("preview-report-url")?.value?.trim() || "";
        const resp = await fetch("/api/reports/commit", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            previewId: currentPreviewId,
            targetMonth,
            reportUrl,
          }),
        });
        const data = await parseJsonSafe(resp);
        if (!resp.ok) {
          throw new Error(data.error || "Database sync failed.");
        }
        window.location.href = data.redirectUrl || "/expenditure_expose";
      } catch (err) {
        setStatus("danger", err.message || "Could not commit report sync.");
        commitBtn.disabled = false;
        commitBtn.textContent = "Commit to Database";
      }
    });
  }

  const cancelBtn = document.getElementById("preview-cancel-btn");
  if (cancelBtn) {
    cancelBtn.addEventListener("click", () => {
      currentPreviewId = null;
      const card = document.getElementById("ingest-preview-card");
      if (card) card.style.display = "none";
      setStatus("", "");
    });
  }
}

document.addEventListener("DOMContentLoaded", () => {
  showTab("gmail");
  wireManualAndCommitHandlers();
  initFirebaseGmail();
});
