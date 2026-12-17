// Client for the Codzee editor API (/api/editor/*), used by Claude Code.
import { API_URL, WEB_URL, VERSION } from "./config.js";

export const NOT_SIGNED_IN = "Not signed in to Codzee. Run /codzee:login to sign in.";
const UNREACHABLE = "Could not reach Codzee. Check your connection and try again.";
const UNEXPECTED =
  "Codzee sent an answer this version of the plugin does not understand. Update the plugin and try again.";

const SEVERITIES = new Set(["critical", "major", "minor"]);
const isStr = (v) => typeof v === "string";
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const isLine = (v) => typeof v === "number" && Number.isInteger(v) && v >= 1;

// Messages are the plugin's own, written for Claude Code. A server message is shown only
// when it carries information the plugin can't know (for example "this repository isn't
// connected to Codzee") and doesn't send the user to another app.
const OWN = {
  0: UNREACHABLE,
  401: NOT_SIGNED_IN,
  413: "These changes are too large to send for review. Review fewer files at a time.",
};
const NAMES_OTHER_APP = /\b(?:VS ?Code|vscode|extension)\b/i;

const CODE_EXPIRED =
  "That sign-in code is invalid or has expired. Codes work once, for 10 minutes. Run /codzee:login to get a new one.";
// Server messages that only say the code itself is bad: replaced by CODE_EXPIRED.
const ABOUT_THE_CODE = /expired|invalid|not valid|already used|used already|unknown code|link/i;

// `own` holds this call's messages by status. An entry is either a string (always used)
// or { text, unless }: Codzee's own message is shown instead when it has one that doesn't
// match `unless` (so a specific reason, such as "your workspace doesn't allow editor
// sign-ins", isn't hidden behind a generic one).
function errorMessage(status, body, own = {}) {
  const msg = body && typeof body === "object" && isStr(body.message) ? body.message.trim() : "";
  const usable = msg !== "" && !NAMES_OTHER_APP.test(msg);
  const entry = own[status];
  if (typeof entry === "string") return entry;
  if (entry && typeof entry === "object") {
    return usable && !entry.unless.test(msg) ? msg.slice(0, 500) : entry.text;
  }
  if (OWN[status]) return OWN[status];
  if (status >= 500) return "Codzee is not available right now. Try again in a few minutes.";
  if (usable) return msg.slice(0, 500);
  if (status === 429) return "Too many requests. Wait a minute and try again.";
  return `Codzee answered with an error (${status}). Try again, or update the plugin.`;
}

async function call(path, { method = "GET", body, token, messages } = {}, parse) {
  const headers = { Accept: "application/json", "User-Agent": `codzee-claude-plugin/${VERSION}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(API_URL + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    return { ok: false, status: 0, message: UNREACHABLE };
  }
  let data = null;
  try {
    data = JSON.parse(await res.text());
  } catch {
    data = null;
  }
  if (!res.ok) return { ok: false, status: res.status, message: errorMessage(res.status, data, messages), data };
  const value = parse(data);
  return value === null ? { ok: false, status: res.status, message: UNEXPECTED } : { ok: true, value };
}

function parseMe(d) {
  if (!d || typeof d !== "object") return null;
  const { workspace, login, limit, used, left, resetsAt } = d;
  if (!isStr(workspace) || !isStr(login) || !isStr(resetsAt) || !isNum(limit) || !isNum(used) || !isNum(left))
    return null;
  return { workspace, login, limit, used, left, resetsAt };
}

function parseFinding(f) {
  if (!f || typeof f !== "object") return null;
  if (!isStr(f.file) || f.file === "" || !isLine(f.line)) return null;
  if (!(f.startLine === null || isLine(f.startLine))) return null;
  if (!isStr(f.severity) || !SEVERITIES.has(f.severity) || !isStr(f.category) || !isStr(f.body)) return null;
  if (!(f.suggestion === null || isStr(f.suggestion))) return null;
  return {
    file: f.file,
    line: f.line,
    startLine: f.startLine,
    severity: f.severity,
    category: f.category,
    body: f.body,
    suggestion: f.suggestion,
  };
}

function parseReview(d) {
  if (!d || typeof d !== "object") return null;
  if (d.status !== "running" && d.status !== "done" && d.status !== "failed") return null;
  const findings = Array.isArray(d.findings) ? d.findings.map(parseFinding).filter(Boolean) : [];
  return {
    status: d.status,
    summary: isStr(d.summary) ? d.summary : null,
    message: isStr(d.message) ? d.message.slice(0, 500) : null,
    findings,
  };
}

// Device sign-in -------------------------------------------------------------
// The user confirms a short code on codzee.io; the plugin polls until it gets a token.
// Field names are accepted in camelCase or in the OAuth device-flow (RFC 8628) spelling.
const TOKEN_RE = /^czed_[A-Za-z0-9_-]{40,60}$/;
const pick = (d, ...keys) => {
  for (const k of keys) if (d && typeof d === "object" && d[k] !== undefined) return d[k];
  return undefined;
};
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

// Only open pages on Codzee's own hosts.
function codzeePage(value) {
  if (!isStr(value)) return null;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    const hosts = [new URL(WEB_URL).host, new URL(API_URL).host];
    if (!(url.protocol === "https:" || (local && url.protocol === "http:"))) return null;
    if (url.username || url.password || !hosts.includes(url.host)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function parseDeviceStart(d) {
  const deviceCode = pick(d, "deviceCode", "device_code");
  const userCode = pick(d, "userCode", "user_code");
  const verificationUri = codzeePage(pick(d, "verificationUri", "verification_uri"));
  if (!isStr(deviceCode) || deviceCode.length < 20 || deviceCode.length > 512) return null;
  if (!isStr(userCode) || !/^[A-Za-z0-9-]{4,24}$/.test(userCode) || !verificationUri) return null;
  const interval = pick(d, "interval");
  const expiresIn = pick(d, "expiresIn", "expires_in");
  return {
    deviceCode,
    userCode,
    verificationUri,
    verificationUriComplete: codzeePage(pick(d, "verificationUriComplete", "verification_uri_complete")),
    interval: isNum(interval) ? clamp(interval, 2, 60) : 5,
    expiresIn: isNum(expiresIn) ? clamp(expiresIn, 60, 1800) : 600,
  };
}

// Statuses that mean "this Codzee doesn't have device sign-in yet".
export const DEVICE_UNSUPPORTED = new Set([404, 405, 501]);

export const api = {
  exchange: (code, deviceName) =>
    call(
      "/api/editor/exchange",
      {
        method: "POST",
        body: { code, deviceName },
        messages: {
          400: { text: CODE_EXPIRED, unless: ABOUT_THE_CODE },
          404: { text: CODE_EXPIRED, unless: ABOUT_THE_CODE },
          410: CODE_EXPIRED,
        },
      },
      (d) =>
      isStr(d?.token) && /^czed_[A-Za-z0-9_-]{40,60}$/.test(d.token) ? { token: d.token } : null
    ),
  me: (token) => call("/api/editor/me", { token }, parseMe),
  revoke: (token) => call("/api/editor/token", { method: "DELETE", token }, (d) => (d?.ok === true ? true : null)),
  startReview: (token, input) =>
    call("/api/editor/reviews", { method: "POST", body: input, token }, (d) =>
      isStr(d?.id) && d.id !== "" ? { id: d.id } : null
    ),
  getReview: (token, id) => call(`/api/editor/reviews/${encodeURIComponent(id)}`, { token }, parseReview),

  deviceStart: (deviceName) =>
    call(
      "/api/editor/device/start",
      { method: "POST", body: { deviceName, client: "claude-code" } },
      parseDeviceStart
    ),

  // Returns { state: "done", token } | "pending" | "slow_down" | "expired" | "denied" | "retry" | "error".
  async deviceToken(deviceCode) {
    const r = await call("/api/editor/device/token", { method: "POST", body: { deviceCode } }, (d) =>
      d && typeof d === "object" ? d : null
    );
    const d = r.ok ? r.value : r.data;
    const token = pick(d, "token", "access_token");
    if (r.ok && isStr(token) && TOKEN_RE.test(token)) return { state: "done", token };
    const err = pick(d, "error", "status");
    if (err === "authorization_pending" || err === "pending") return { state: "pending" };
    if (err === "slow_down") return { state: "slow_down" };
    if (err === "expired_token" || err === "expired") return { state: "expired" };
    if (err === "access_denied" || err === "denied") return { state: "denied" };
    if (r.status === 0 || r.status === 429 || r.status >= 500) return { state: "retry", message: r.message };
    return { state: "error", message: r.ok ? UNEXPECTED : r.message };
  },
};

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// "14 of 20 editor reviews left this month, resets 1 January"
export function usageLine(me) {
  if (!me) return null;
  const d = new Date(me.resetsAt);
  const resets = Number.isNaN(d.getTime()) ? "" : `, resets ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return `${me.left} of ${me.limit} editor reviews left this month${resets}`;
}
