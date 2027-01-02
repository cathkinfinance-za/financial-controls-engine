import dns from "dns/promises";
import net from "net";
import * as cheerio from "cheerio";
import { GoogleGenAI } from "@google/genai";

const SHORT_MONTHS = [
  "jan", "feb", "mar", "apr", "may", "jun",
  "jul", "aug", "sep", "oct", "nov", "dec",
];
const FULL_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const MONTH_NAME_TO_INDEX = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
};

function getAiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { "User-Agent": "aistudio-build" } },
  });
}

export function buildMonthMeta(year, monthIndex, isFallback = false) {
  const safeYear = Number(year);
  const safeIdx = Number(monthIndex);
  if (
    !Number.isInteger(safeYear) ||
    safeYear < 2020 ||
    safeYear > 2100 ||
    !Number.isInteger(safeIdx) ||
    safeIdx < 0 ||
    safeIdx > 11
  ) {
    return null;
  }
  const monthKey = `${SHORT_MONTHS[safeIdx]}_${safeYear}`;
  const monthLabel = `${FULL_MONTHS[safeIdx]} ${safeYear}`;
  const reportMonthDate = `${safeYear}-${String(safeIdx + 1).padStart(2, "0")}-01`;
  const nextDate = new Date(Date.UTC(safeYear, safeIdx + 1, 1));
  const nextMonthDate = nextDate.toISOString().slice(0, 10);
  return {
    year: safeYear,
    monthIndex: safeIdx,
    monthKey,
    monthLabel,
    reportMonthDate,
    nextMonthDate,
    isFallback: Boolean(isFallback),
  };
}

export function detectReportPeriod(text, explicitMonth, options = {}) {
  const { allowFallback = true } = options;

  if (explicitMonth && /^\d{4}-\d{2}$/.test(explicitMonth.trim())) {
    const [y, m] = explicitMonth.trim().split("-").map(Number);
    const meta = buildMonthMeta(y, m - 1);
    if (meta) return meta;
  }
  if (explicitMonth && /^[a-z]{3}_\d{4}$/i.test(explicitMonth.trim())) {
    const [mStr, yStr] = explicitMonth.trim().toLowerCase().split("_");
    const idx = SHORT_MONTHS.indexOf(mStr);
    if (idx !== -1) return buildMonthMeta(Number(yStr), idx);
  }

  const rawText = String(text || "");
  const cleanedText = rawText
    .split(/\r?\n/)
    .filter(
      (line) =>
        !/^\s*(Date|Sent|Printed|Generated|Exported|Run Date|On\s+.+wrote:)\s*[:]/i.test(line) &&
        !/\bOn\s+\w+,\s+\w+\s+\d{1,2},\s+20\d{2}/i.test(line)
    )
    .join("\n")
    .replace(
      /\b(?:Date|Sent|Printed|Generated|Exported|Run Date)\s*:\s*[^;\n\r|]{3,80}/gi,
      " "
    );

  const monthNamesRegex =
    "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec";

  // 1. Explicit date range: "1 November 2026 to 30 November 2026" or "01 Nov 2026 - 30 Nov 2026"
  const fullRangeMatch = cleanedText.match(
    new RegExp(
      `\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(${monthNamesRegex})(?:\\s+(20\\d{2}))?\\s+(?:to|-|–|through|until)\\s+\\d{1,2}(?:st|nd|rd|th)?\\s+(${monthNamesRegex})\\s+(20\\d{2})\\b`,
      "i"
    )
  );
  if (fullRangeMatch) {
    const idx = MONTH_NAME_TO_INDEX[fullRangeMatch[3].toLowerCase()];
    const year = Number(fullRangeMatch[4]);
    const meta = buildMonthMeta(year, idx);
    if (meta) return meta;
  }

  // 2. Numeric DD/MM/YYYY or DD-MM-YYYY range: "01/11/2026 to 30/11/2026"
  const dmyRangeMatch = cleanedText.match(
    /\b\d{1,2}[/-]\d{1,2}[/-](20\d{2})\s+(?:to|-|–|through|until)\s+\d{1,2}[/-](\d{1,2})[/-](20\d{2})\b/i
  );
  if (dmyRangeMatch) {
    const meta = buildMonthMeta(Number(dmyRangeMatch[3]), Number(dmyRangeMatch[2]) - 1);
    if (meta) return meta;
  }

  // 3. ISO YYYY-MM-DD range: "2026-11-01 to 2026-11-30"
  const isoRangeMatch = cleanedText.match(
    /\b20\d{2}[/-]\d{1,2}[/-]\d{1,2}\s+(?:to|-|–|through|until)\s+(20\d{2})[/-](0?[1-9]|1[0-2])[/-]\d{1,2}\b/i
  );
  if (isoRangeMatch) {
    const meta = buildMonthMeta(Number(isoRangeMatch[1]), Number(isoRangeMatch[2]) - 1);
    if (meta) return meta;
  }

  // 4. Context near "Community Report", "Period", "Month Ended", or "Statement" (lazy scan)
  const contextMatch = cleanedText.match(
    new RegExp(
      `(?:Community Report|For the period|Reporting Period|For the month ended|Month Ended|Period Ending|Period Ended|Period)[^\\n\\r]{0,140}?\\b(${monthNamesRegex})[-\\s,]+(20\\d{2})\\b`,
      "i"
    )
  );
  if (contextMatch) {
    const idx = MONTH_NAME_TO_INDEX[contextMatch[1].toLowerCase()];
    const year = Number(contextMatch[2]);
    const meta = buildMonthMeta(year, idx);
    if (meta) return meta;
  }

  const monthNamePattern = new RegExp(`\\b(${monthNamesRegex})[-\\s,]+(20\\d{2})\\b`, "gi");
  const matches = [...cleanedText.matchAll(monthNamePattern)];
  if (matches.length > 0) {
    const first = matches[0];
    const idx = MONTH_NAME_TO_INDEX[first[1].toLowerCase()];
    const year = Number(first[2]);
    const meta = buildMonthMeta(year, idx);
    if (meta) return meta;
  }

  // 6. Fallback YYYY-MM or YYYY/MM
  const isoMatch = cleanedText.match(/\b(20\d{2})[-/](0[1-9]|1[0-2])(?:[-/]\d{2})?\b/);
  if (isoMatch) {
    return buildMonthMeta(Number(isoMatch[1]), Number(isoMatch[2]) - 1);
  }

  if (!allowFallback) return null;

  // Default to current UTC month only if nothing matched
  const now = new Date();
  return buildMonthMeta(now.getUTCFullYear(), now.getUTCMonth(), true);
}

export function decodeBase64Url(data) {
  if (!data) return "";
  const normalized = data.replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(normalized, "base64").toString("utf8");
}

export function extractEmailBodiesFromGmailMessage(payload) {
  let html = "";
  let text = "";

  function walk(part) {
    if (!part) return;
    const mime = (part.mimeType || "").toLowerCase();
    if (part.body?.data) {
      const decoded = decodeBase64Url(part.body.data);
      if (mime === "text/html") html += "\n" + decoded;
      else if (mime === "text/plain") text += "\n" + decoded;
      else if (!mime.startsWith("multipart/")) text += "\n" + decoded;
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  }

  walk(payload);
  return { html: html.trim(), text: text.trim() };
}

export function extractReportLinksFromEmail({ html = "", text = "", subject = "" }) {
  let communityReportUrl = null;
  let levyRollUrl = null;
  const otherUrls = [];
  const allCandidateLinks = [];

  const isIgnoredUrl = (url) =>
    /airtable\.com|facebook\.com|instagram\.com|linkedin\.com|twitter\.com|x\.com|youtube\.com|unsubscribe|mailto:|tel:/i.test(
      String(url || "")
    );

  const isBareWeconnectuHome = (url) =>
    /^https?:\/\/(?:www\.)?weconnectu\.co\.za\/?$/i.test(String(url || "").trim());

  if (html) {
    const $ = cheerio.load(html);
    $("a[href]").each((_, el) => {
      const href = ($(el).attr("href") || "").trim();
      const label = $(el).text().replace(/\s+/g, " ").trim();
      if (!/^https?:\/\//i.test(href) || isIgnoredUrl(href)) return;

      const contextText = $(el)
        .closest("p, td, th, li, div, tr")
        .text()
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
      const lowerLabel = label.toLowerCase();
      allCandidateLinks.push({ label, lowerLabel, contextText, href });

      if (lowerLabel.includes("levy roll") && !lowerLabel.includes("community report")) {
        if (!levyRollUrl) levyRollUrl = href;
      } else if (
        lowerLabel.includes("community report") ||
        ((lowerLabel.includes("click here") ||
          lowerLabel.includes("view") ||
          lowerLabel.includes("download") ||
          lowerLabel.includes("report") ||
          lowerLabel.includes("open")) &&
          contextText.includes("community report") &&
          !lowerLabel.includes("levy roll"))
      ) {
        if (!communityReportUrl) communityReportUrl = href;
      } else {
        otherUrls.push({ label, href });
      }
    });
  }

  // Prefer any HTML anchor pointing to a non-homepage WeConnectU URL if label match missed
  if (!communityReportUrl) {
    const weconnectAnchor = allCandidateLinks.find(
      (item) =>
        /weconnectu/i.test(item.href) &&
        !isBareWeconnectuHome(item.href) &&
        !item.lowerLabel.includes("levy roll") &&
        !item.lowerLabel.includes("unsubscribe")
    );
    if (weconnectAnchor) {
      communityReportUrl = weconnectAnchor.href;
    }
  }

  const combinedText = `${subject}\n${text}\n${html ? cheerio.load(html).text() : ""}`;

  // Fallback regex extraction when links appear as plain text next to labels
  if (!communityReportUrl) {
    const labelThenUrl = combinedText.match(
      /Community Report[^\n]*?[\s:(-]*(https?:\/\/[^\s<>"')]+)/i
    );
    if (labelThenUrl && !isIgnoredUrl(labelThenUrl[1])) {
      communityReportUrl = labelThenUrl[1];
    } else {
      const weconnectMatch = combinedText.match(
        /https?:\/\/[^\s<>"')]*weconnectu[^\s<>"')]+/i
      );
      if (weconnectMatch && !isIgnoredUrl(weconnectMatch[0]) && !isBareWeconnectuHome(weconnectMatch[0])) {
        communityReportUrl = weconnectMatch[0];
      } else {
        const reportAnchor = allCandidateLinks.find(
          (item) =>
            !isBareWeconnectuHome(item.href) &&
            /\b(report|view|download|click here|statement)\b/i.test(item.lowerLabel) &&
            !item.lowerLabel.includes("levy roll")
        );
        if (reportAnchor) {
          communityReportUrl = reportAnchor.href;
        } else {
          const allTextUrls = [...combinedText.matchAll(/https?:\/\/[^\s<>"')]+/gi)]
            .map((m) => m[0])
            .filter((u) => !isIgnoredUrl(u) && !isBareWeconnectuHome(u));
          if (allTextUrls.length > 0) {
            communityReportUrl = allTextUrls[0];
          } else if (allCandidateLinks.length > 0) {
            const firstNonHome = allCandidateLinks.find((l) => !isBareWeconnectuHome(l.href));
            if (firstNonHome) communityReportUrl = firstNonHome.href;
          }
        }
      }
    }
  }

  if (!levyRollUrl) {
    const levyMatch = combinedText.match(
      /Levy Roll[^\n]*?[\s:(-]*(https?:\/\/[^\s<>"')]+)/i
    );
    if (levyMatch && !isIgnoredUrl(levyMatch[1])) levyRollUrl = levyMatch[1];
  }

  const period = detectReportPeriod(combinedText);

  return {
    communityReportUrl,
    levyRollUrl,
    otherUrls: otherUrls.slice(0, 5),
    period,
    plainText: combinedText.replace(/\s+/g, " ").trim().slice(0, 1200),
  };
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return (
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe80") ||
    lower.startsWith("::ffff:127.") ||
    lower.startsWith("::ffff:10.") ||
    lower.startsWith("::ffff:192.168.") ||
    lower.startsWith("::ffff:169.254.")
  );
}

export async function validateSafeExternalUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("Invalid report URL format.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Report URL must start with https:// or http://.");
  }

  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local or internal URLs are not allowed.");
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error("Private network IP addresses are not allowed.");
    }
    return parsed.toString();
  }

  const addresses = await dns.lookup(host, { all: true }).catch(() => []);
  if (!addresses.length) {
    throw new Error(`Could not resolve host "${host}".`);
  }
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) {
      throw new Error("Resolved host points to a restricted network address.");
    }
  }
  return parsed.toString();
}

export async function fetchReportDocument(rawUrl) {
  let currentUrl = await validateSafeExternalUrl(rawUrl);

  for (let hop = 0; hop < 6; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    let response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/pdf,text/csv;q=0.9,*/*;q=0.8",
        },
      });
    } finally {
      clearTimeout(timer);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) break;
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = await validateSafeExternalUrl(nextUrl);
      continue;
    }

    if (!response.ok) {
      throw new Error(`Upstream report server returned HTTP ${response.status}.`);
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const buffer = Buffer.from(await response.arrayBuffer());
    return {
      finalUrl: currentUrl,
      contentType,
      buffer,
    };
  }

  throw new Error("Too many redirects while fetching the Community Report URL.");
}

export function parseZAR(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  let s = String(raw).replace(/\u00a0/g, " ").trim();
  if (!s || s === "-" || s === "—" || s === "N/A") return null;

  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1).trim();
  }
  if (/DR$/i.test(s)) {
    s = s.replace(/DR$/i, "").trim();
  } else if (/CR$/i.test(s)) {
    s = s.replace(/CR$/i, "").trim();
  }

  // Strip currency symbol R / ZAR and whitespace thousand separators
  s = s.replace(/^(ZAR|R)\s*/i, "").replace(/\s+/g, "");

  // Handle comma decimal vs thousand separator:
  // If formatted like "12,345.67" -> remove commas
  // If formatted like "12.345,67" or "1234,56" -> replace comma with dot
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) {
    s = s.replace(/,/g, "");
  } else if (/^\d+(,\d{1,2})$/.test(s)) {
    s = s.replace(",", ".");
  } else {
    s = s.replace(/,/g, "");
  }

  s = s.replace(/[^0-9.]/g, "");
  if (!s) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  return negative ? -num : num;
}

export function parseFlexibleDate(raw) {
  const s = String(raw || "").replace(/\u00a0/g, " ").trim();
  if (!s) return null;

  const iso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  }

  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
  }

  const dMonY = s.match(
    /^(\d{1,2})\s+(Jan|January|Feb|February|Mar|March|Apr|April|May|Jun|June|Jul|July|Aug|August|Sep|Sept|September|Oct|October|Nov|November|Dec|December)\s+(20\d{2})$/i
  );
  if (dMonY) {
    const idx = MONTH_NAME_TO_INDEX[dMonY[2].toLowerCase()];
    if (idx !== undefined) {
      return `${dMonY[3]}-${String(idx + 1).padStart(2, "0")}-${dMonY[1].padStart(2, "0")}`;
    }
  }
  return null;
}

function normalizeGlCode(raw) {
  const s = String(raw || "").replace(/\s+/g, "").trim();
  if (/^(?:[12]\d{3}(?:\/\d{3})?|RFI[A-Z0-9/-]*|RFE[A-Z0-9/-]*)$/i.test(s)) {
    return s.toUpperCase();
  }
  return null;
}

function parseCsvLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseTableRowsMatrix(rows) {
  const budgetRows = [];
  const cashbookRows = [];

  if (!rows || rows.length === 0) return { budgetRows, cashbookRows };

  // Find header row index if present
  let headerIdx = -1;
  let headers = [];
  for (let i = 0; i < Math.min(rows.length, 5); i++) {
    const joined = rows[i].map((c) => c.toLowerCase()).join(" | ");
    if (
      joined.includes("gl") ||
      joined.includes("account") ||
      joined.includes("budget") ||
      joined.includes("ytd") ||
      joined.includes("transaction") ||
      (joined.includes("date") && joined.includes("amount"))
    ) {
      headerIdx = i;
      headers = rows[i].map((c) => c.toLowerCase().trim());
      break;
    }
  }

  const isCashbookHeader = headers.some(
    (h) => h.includes("date") || h.includes("transaction") || h.includes("payee") || h.includes("reference")
  ) && headers.some((h) => h.includes("amount") || h.includes("debit") || h.includes("credit") || h.includes("total"));

  const isBudgetHeader = headers.some(
    (h) => h.includes("budget") || h.includes("ytd") || h.includes("variance") || h.includes("gl")
  ) && !isCashbookHeader;

  const startIdx = headerIdx >= 0 ? headerIdx + 1 : 0;

  if (isCashbookHeader || (!isBudgetHeader && rows.some((r) => parseFlexibleDate(r[0])))) {
    const dateIdx = headers.findIndex((h) => h.includes("date"));
    const descIdx = headers.findIndex(
      (h) => h.includes("description") || h.includes("detail") || h.includes("transaction") || h.includes("narrative") || h.includes("payee")
    );
    const amountIdx = headers.findIndex((h) => h === "amount" || h.includes("amount") || h.includes("total"));
    const debitIdx = headers.findIndex((h) => h.includes("debit") || h.includes("payment") || h.includes("outflow"));
    const creditIdx = headers.findIndex((h) => h.includes("credit") || h.includes("receipt") || h.includes("inflow"));
    const glIdx = headers.findIndex((h) => h === "gl" || h.includes("gl code") || h.includes("gl_code") || h.includes("account"));
    const allocIdx = headers.findIndex((h) => h.includes("alloc"));
    const supplierIdx = headers.findIndex((h) => h.includes("supplier") || h.includes("vendor"));
    const typeIdx = headers.findIndex((h) => h.includes("type"));

    for (let i = startIdx; i < rows.length; i++) {
      const cols = rows[i];
      if (!cols || cols.length < 3) continue;
      const dCol = dateIdx >= 0 ? cols[dateIdx] : cols[0];
      const txDate = parseFlexibleDate(dCol);
      if (!txDate) continue;

      const textCol =
        (descIdx >= 0 ? cols[descIdx] : cols[1]) ||
        cols.find((c, idx) => idx !== 0 && !parseFlexibleDate(c) && parseZAR(c) === null) ||
        "";
      if (!textCol || /^(total|balance|opening|closing)/i.test(textCol)) continue;

      let amt = amountIdx >= 0 ? parseZAR(cols[amountIdx]) : null;
      let txType = typeIdx >= 0 ? cols[typeIdx] : "";

      if (amt === null && (debitIdx >= 0 || creditIdx >= 0)) {
        const debitVal = debitIdx >= 0 ? parseZAR(cols[debitIdx]) : null;
        const creditVal = creditIdx >= 0 ? parseZAR(cols[creditIdx]) : null;
        if (debitVal !== null && debitVal !== 0) {
          amt = -Math.abs(debitVal);
          if (!txType) txType = "Payment";
        } else if (creditVal !== null && creditVal !== 0) {
          amt = Math.abs(creditVal);
          if (!txType) txType = "Receipt";
        }
      }

      if (amt === null) {
        // Fallback: pick first numeric column after description
        for (let c = 1; c < cols.length; c++) {
          const parsed = parseZAR(cols[c]);
          if (parsed !== null) {
            amt = parsed;
            break;
          }
        }
      }
      if (amt === null || amt === 0) continue;

      if (!txType) txType = amt < 0 ? "Payment" : "Receipt";

      const allocRaw = allocIdx >= 0 ? cols[allocIdx] : glIdx >= 0 ? cols[glIdx] : "";
      const glFromCol = glIdx >= 0 ? normalizeGlCode(cols[glIdx]) : null;
      const glMatch =
        glFromCol ||
        normalizeGlCode((allocRaw || "").match(/\b(?:[12]\d{3}(?:\/\d{3})?|RFI[A-Z0-9/-]*|RFE[A-Z0-9/-]*)\b/i)?.[0]) ||
        normalizeGlCode(textCol.match(/\b(?:[12]\d{3}(?:\/\d{3})?)\b/)?.[0]);
      const supplierCode = supplierIdx >= 0 ? (cols[supplierIdx] || "").trim() : "";

      cashbookRows.push({
        transaction_date: txDate,
        transaction_text: textCol.trim(),
        amount: Number(amt.toFixed(2)),
        transaction_type: txType.trim(),
        allocation_raw: (allocRaw || glMatch || "").trim(),
        gl_code: glMatch || "",
        supplier_code: supplierCode,
      });
    }
    if (cashbookRows.length > 0) return { budgetRows, cashbookRows };
  }

  // Try parsing as Budget / Income & Expenditure GL table
  const glIdx = headers.findIndex((h) => h.includes("gl") || h === "code" || h.includes("account"));
  const descIdx = headers.findIndex((h) => h.includes("desc") || h.includes("name") || h.includes("item"));
  const monthIdx = headers.findIndex(
    (h) => (h.includes("month") || h.includes("current") || h.includes("period") || /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i.test(h)) && !h.includes("ytd") && !h.includes("budget")
  );
  const ytdIdx = headers.findIndex((h) => (h === "ytd" || h.includes("ytd actual") || h.includes("actual ytd")) && !h.includes("budget"));
  const ytdBudgetIdx = headers.findIndex((h) => h.includes("budget ytd") || h.includes("ytd budget") || h.includes("budget_ytd"));
  const varIdx = headers.findIndex((h) => h.includes("variance"));
  const totalBudgetIdx = headers.findIndex((h) => h.includes("annual") || h.includes("total budget") || h.includes("full year"));

  for (let i = startIdx; i < rows.length; i++) {
    const cols = rows[i];
    if (!cols || cols.length < 3) continue;

    let glCode = glIdx >= 0 ? normalizeGlCode(cols[glIdx]) : null;
    let desc = descIdx >= 0 ? cols[descIdx] : "";

    if (!glCode) {
      // Check first two columns for GL code or combined "2100/001 - Security"
      for (let c = 0; c < Math.min(2, cols.length); c++) {
        const direct = normalizeGlCode(cols[c]);
        if (direct) {
          glCode = direct;
          if (!desc && cols[c + 1]) desc = cols[c + 1];
          break;
        }
        const combined = cols[c].match(/^((?:[12]\d{3}(?:\/\d{3})?|RFI[A-Z0-9/-]*|RFE[A-Z0-9/-]*))\s*[-–:]\s*(.+)$/i);
        if (combined) {
          glCode = normalizeGlCode(combined[1]);
          desc = combined[2].trim();
          break;
        }
      }
    }
    if (!glCode) continue;

    // Gather numeric values
    const numCols = [];
    for (let c = 0; c < cols.length; c++) {
      if (c === glIdx || c === descIdx) continue;
      const val = parseZAR(cols[c]);
      if (val !== null) numCols.push({ index: c, val });
    }
    if (numCols.length === 0) continue;

    const getAt = (idx) => (idx >= 0 && idx < cols.length ? parseZAR(cols[idx]) : null);

    let monthActual = getAt(monthIdx);
    let ytd = getAt(ytdIdx);
    let budgetYtd = getAt(ytdBudgetIdx);
    let variance = getAt(varIdx);
    let totalBudget = getAt(totalBudgetIdx);

    // Positional fallback if headers were absent/non-standard
    if (ytd === null && budgetYtd === null) {
      if (numCols.length >= 5) {
        monthActual = monthActual ?? numCols[0].val;
        ytd = numCols[1].val;
        budgetYtd = numCols[2].val;
        variance = variance ?? numCols[3].val;
        totalBudget = totalBudget ?? numCols[4].val;
      } else if (numCols.length === 4) {
        monthActual = monthActual ?? numCols[0].val;
        ytd = numCols[1].val;
        budgetYtd = numCols[2].val;
        totalBudget = totalBudget ?? numCols[3].val;
        variance = variance ?? Number((ytd - budgetYtd).toFixed(2));
      } else if (numCols.length === 3) {
        monthActual = monthActual ?? numCols[0].val;
        ytd = numCols[1].val;
        budgetYtd = numCols[2].val;
        variance = variance ?? Number((ytd - budgetYtd).toFixed(2));
        totalBudget = totalBudget ?? budgetYtd;
      } else if (numCols.length === 2) {
        monthActual = monthActual ?? numCols[0].val;
        ytd = numCols[0].val;
        budgetYtd = numCols[1].val;
        variance = Number((ytd - budgetYtd).toFixed(2));
        totalBudget = budgetYtd;
      } else {
        monthActual = monthActual ?? numCols[0].val;
        ytd = numCols[0].val;
        budgetYtd = 0;
        variance = ytd;
        totalBudget = 0;
      }
    }

    budgetRows.push({
      gl_code: glCode,
      description: (desc || glCode).trim(),
      month_actual: Number((monthActual ?? 0).toFixed(2)),
      ytd: Number((ytd ?? 0).toFixed(2)),
      budget_ytd: Number((budgetYtd ?? 0).toFixed(2)),
      variance: Number((variance ?? ((ytd ?? 0) - (budgetYtd ?? 0))).toFixed(2)),
      total_budget: Number((totalBudget ?? budgetYtd ?? 0).toFixed(2)),
    });
  }

  return { budgetRows, cashbookRows };
}

export function detectHtmlAccessBlock(html) {
  const $ = cheerio.load(html || "");
  const title = $("title").text().toLowerCase();
  const bodyText = $("body").text().replace(/\s+/g, " ").trim();
  const hasPasswordInput = $('input[type="password"]').length > 0;
  const hasTables = $("table tr").length > 3;

  if (hasPasswordInput || (title.includes("login") && !hasTables)) {
    return "The report link requires a WeConnectU login session. Open the link in your browser, save the loaded page as HTML or PDF, and upload it using the fallback uploader below.";
  }
  if (!hasTables && bodyText.length < 300) {
    return "The report URL appears to render dynamically in the browser without static tables. Open the link in your browser, save the loaded page as HTML or PDF, and upload it below.";
  }
  return null;
}

export function parseHtmlReportDeterministic(html) {
  const $ = cheerio.load(html || "");
  const allBudget = new Map();
  const allCashbook = [];

  $("table").each((_, tableEl) => {
    const matrix = [];
    $(tableEl)
      .find("tr")
      .each((__, tr) => {
        // Ignore outer wrapper rows that contain nested tables
        if ($(tr).find("table").length > 0) return;
        const cells = [];
        $(tr)
          .children("th, td")
          .each((___, cell) => {
            cells.push($(cell).text().replace(/\s+/g, " ").trim());
          });
        if (cells.some((c) => c.length > 0)) {
          matrix.push(cells);
        }
      });

    if (matrix.length < 2) return;
    const { budgetRows, cashbookRows } = parseTableRowsMatrix(matrix);
    for (const row of budgetRows) {
      allBudget.set(row.gl_code, row);
    }
    for (const row of cashbookRows) {
      allCashbook.push(row);
    }
  });

  const rawBodyText = $("body").text();
  const fullText = rawBodyText.replace(/\s+/g, " ").trim();
  return {
    budgetRows: [...allBudget.values()],
    cashbookRows: allCashbook,
    detectedPeriod: detectReportPeriod(rawBodyText),
    extractedText: fullText,
  };
}

export function parseCsvReportDeterministic(csvText) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const matrix = lines.map(parseCsvLine);
  const { budgetRows, cashbookRows } = parseTableRowsMatrix(matrix);
  return {
    budgetRows,
    cashbookRows,
    detectedPeriod: detectReportPeriod(csvText),
    extractedText: csvText.slice(0, 12000),
  };
}

export async function extractWithGeminiFallback({ text = "", pdfBuffer = null, periodHint = "" }) {
  const ai = getAiClient();
  if (!ai) {
    throw new Error(
      "Could not parse tables automatically and GEMINI_API_KEY is not configured for fallback extraction."
    );
  }

  const prompt = `Extract all financial data from this Cathkin Estate WeConnectU Community Report${
    periodHint ? ` (period hint: ${periodHint})` : ""
  }.
Return structured JSON with:
1. "report_period_month": YYYY-MM format (e.g. "2026-11")
2. "budget_rows": every Income (1xxx/RFI) and Expenditure (2xxx/RFE) GL line item with gl_code, description, month_actual (numeric), ytd (numeric), budget_ytd (numeric), variance (numeric), total_budget (numeric).
3. "cashbook_rows": every cashbook/bank transaction row with transaction_date (YYYY-MM-DD), transaction_text, amount (negative for payments/expenses, positive for receipts/income), transaction_type ("Payment" or "Receipt"), allocation_raw, gl_code, supplier_code.
Use exact numbers from the report without inventing rows.`;

  const input = pdfBuffer
    ? [
        {
          type: "document",
          mime_type: "application/pdf",
          data: pdfBuffer.toString("base64"),
        },
        { type: "text", text: prompt },
      ]
    : `${prompt}\n\nREPORT TEXT:\n${text.slice(0, 80000)}`;

  const interaction = await ai.interactions.create({
    model: "gemini-helium",
    input,
    store: false,
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: {
        type: "object",
        properties: {
          report_period_month: { type: "string" },
          budget_rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                gl_code: { type: "string" },
                description: { type: "string" },
                month_actual: { type: "number" },
                ytd: { type: "number" },
                budget_ytd: { type: "number" },
                variance: { type: "number" },
                total_budget: { type: "number" },
              },
              required: ["gl_code", "description", "month_actual", "ytd", "budget_ytd"],
            },
          },
          cashbook_rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                transaction_date: { type: "string" },
                transaction_text: { type: "string" },
                amount: { type: "number" },
                transaction_type: { type: "string" },
                allocation_raw: { type: "string" },
                gl_code: { type: "string" },
                supplier_code: { type: "string" },
              },
              required: ["transaction_date", "transaction_text", "amount"],
            },
          },
        },
        required: ["budget_rows", "cashbook_rows"],
      },
    },
  });

  const parsed = JSON.parse(interaction.output_text?.trim() || "{}");
  const budgetRows = (parsed.budget_rows || [])
    .map((r) => ({
      gl_code: normalizeGlCode(r.gl_code) || String(r.gl_code || "").trim(),
      description: String(r.description || "").trim(),
      month_actual: Number(r.month_actual || 0),
      ytd: Number(r.ytd || 0),
      budget_ytd: Number(r.budget_ytd || 0),
      variance: Number(
        r.variance !== undefined ? r.variance : Number(r.ytd || 0) - Number(r.budget_ytd || 0)
      ),
      total_budget: Number(r.total_budget || 0),
    }))
    .filter((r) => r.gl_code);

  const cashbookRows = (parsed.cashbook_rows || [])
    .map((r) => {
      const txDate = parseFlexibleDate(r.transaction_date);
      const amt = Number(r.amount || 0);
      if (!txDate || !r.transaction_text || !Number.isFinite(amt) || amt === 0) return null;
      return {
        transaction_date: txDate,
        transaction_text: String(r.transaction_text).trim(),
        amount: Number(amt.toFixed(2)),
        transaction_type: String(r.transaction_type || (amt < 0 ? "Payment" : "Receipt")).trim(),
        allocation_raw: String(r.allocation_raw || r.gl_code || "").trim(),
        gl_code: normalizeGlCode(r.gl_code) || String(r.gl_code || "").trim(),
        supplier_code: String(r.supplier_code || "").trim(),
      };
    })
    .filter(Boolean);

  return {
    budgetRows,
    cashbookRows,
    detectedPeriod: detectReportPeriod(parsed.report_period_month || periodHint),
  };
}
