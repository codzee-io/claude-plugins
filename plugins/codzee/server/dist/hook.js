import { createRequire } from 'module'; const require = createRequire(import.meta.url);

// src/store.js
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
var HOME = process.env.CODZEE_HOME || path.join(os.homedir(), ".codzee", "claude-code");
var TOKEN_RE = /^czed_[A-Za-z0-9_-]{40,60}$/;
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 448 });
}
function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}
function writeFile(file, text2) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text2, { mode: 384 });
  fs.renameSync(tmp, file);
}
var writeJSON = (file, data) => writeFile(file, JSON.stringify(data, null, 2));
var key = (text2) => crypto.createHash("sha256").update(text2).digest("hex").slice(0, 24);
var tokenFile = () => path.join(HOME, "token");
function getToken() {
  try {
    const t = fs.readFileSync(tokenFile(), "utf8").trim();
    return TOKEN_RE.test(t) ? t : null;
  } catch {
    return null;
  }
}
var settingsFile = () => path.join(HOME, "settings.json");
var OPTIONS = ["autoReview", "reviewOnFinish"];
function readSettings() {
  const s = readJSON(settingsFile(), {});
  const all = {};
  for (const o of OPTIONS) if (typeof s[o] === "boolean") all[o] = s[o];
  const repos = s.repos && typeof s.repos === "object" ? s.repos : {};
  return { all, repos };
}
function getSettings(root = null) {
  const { all, repos } = readSettings();
  const own = root && repos[root] || {};
  const out = {};
  const source = {};
  for (const o of OPTIONS) {
    if (typeof own[o] === "boolean") {
      out[o] = own[o];
      source[o] = "this repository";
    } else if (typeof all[o] === "boolean") {
      out[o] = all[o];
      source[o] = "all repositories";
    } else {
      out[o] = false;
      source[o] = "default";
    }
  }
  return { ...out, source };
}
var reviewFile = (root) => path.join(HOME, "reviews", `${key(root)}.json`);
function getLastReview(root) {
  return readJSON(reviewFile(root), null);
}
function saveLastReview(root, record2) {
  writeJSON(reviewFile(root), { ...record2, root, savedAt: (/* @__PURE__ */ new Date()).toISOString() });
}
var turnFile = (sessionId) => path.join(HOME, "sessions", `${key(String(sessionId || "default"))}.json`);
function getTurn(sessionId) {
  return readJSON(turnFile(sessionId), null);
}
function saveTurn(sessionId, state) {
  writeJSON(turnFile(sessionId), { ...state, at: Date.now() });
}

// src/changes.js
import { execFile } from "node:child_process";
import fs2 from "node:fs/promises";
import path2 from "node:path";
import crypto2 from "node:crypto";
var MAX_DIFF_CHARS = 4e5;
var MAX_FILES = 300;
var MAX_PATH = 500;
var MAX_BYTES = 5 * 1024 * 1024;
var MAX_REMOTES = 5;
var SNIFF_BYTES = 8e3;
var NO_REMOTE = "This folder has no git remote";
var NO_DEFAULT_BRANCH = "Couldn't find the remote's default branch. Run git fetch and try again.";
var SHALLOW = "This is a shallow clone. Run git fetch --unshallow and try again.";
var NOT_REPO = "This folder isn't inside a git repository.";
var NO_COMMITS = "This repository has no commits yet.";
var NO_GIT = "Git isn't installed or isn't on your PATH.";
var CANT_READ = "Couldn't read your changes from git.";
var NOTHING = "No changes to review";
var NOTHING_UNCOMMITTED = "No uncommitted changes";
var NOTHING_COMMITTED = "No commits on this branch yet";
var SCOPES = ["all", "committed", "uncommitted"];
var ChangeError = class extends Error {
};
var PRE = ["-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.fsmonitor=false", "--no-pager"];
var DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];
function rawGit(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...PRE, ...args],
      { cwd, encoding: "buffer", maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve({ code: 0, stdout, stderr: stderr.toString("utf8") });
        if (err.code === "ENOENT") return reject(new ChangeError(NO_GIT));
        resolve({
          code: typeof err.code === "number" ? err.code : 127,
          stdout: stdout ?? Buffer.alloc(0),
          stderr: stderr ? stderr.toString("utf8") : err.message
        });
      }
    );
  });
}
var git = (repo, args) => rawGit(args, repo.root);
var text = (r) => r.stdout.toString("utf8");
async function openRepo(dir) {
  const r = await rawGit(["rev-parse", "--show-toplevel"], dir);
  if (r.code !== 0) throw new ChangeError(NOT_REPO);
  return { root: text(r).trim() };
}
var stripCredentials = (url) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1").replace(/[?#].*$/, "");
async function remotes(repo) {
  const out = [];
  for (const name of ["origin", "upstream"]) {
    const r = await git(repo, ["remote", "get-url", name]);
    const url = r.code === 0 ? stripCredentials(text(r).trim()) : "";
    if (url && url.length <= MAX_PATH) out.push(url);
  }
  return out.slice(0, MAX_REMOTES);
}
async function mergeBase(repo) {
  const head = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (head.code !== 0) throw new ChangeError(NO_COMMITS);
  for (const ref of ["origin/HEAD", "origin/main", "origin/master"]) {
    const r = await git(repo, ["merge-base", "HEAD", ref]);
    const sha = text(r).trim();
    if (r.code === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(sha)) return sha;
  }
  const shallow = await git(repo, ["rev-parse", "--is-shallow-repository"]);
  throw new ChangeError(text(shallow).trim() === "true" ? SHALLOW : NO_DEFAULT_BRANCH);
}
var SECRET_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/;
var SECRET_NAMES = /* @__PURE__ */ new Set([
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".envrc",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  "credentials",
  "credentials.json"
]);
var ENV_FILE = /^\.env(?:\..+)?$/;
var SAFE_ENV = /\.(?:example|sample|template|dist|defaults?)$/;
function isSecretPath(p) {
  const name = (p.split("/").pop() ?? "").toLowerCase();
  if (ENV_FILE.test(name)) return !SAFE_ENV.test(name);
  return SECRET_NAMES.has(name) || SECRET_EXT.test(name);
}
function chunkPaths(chunk) {
  const m = chunk.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/m);
  return m ? [m[1], m[2]] : [];
}
var LINK_MODES = /* @__PURE__ */ new Set(["120000", "160000"]);
async function changedPaths(repo, from, to) {
  const range = [from, ...to ? [to] : [], "--"];
  const numstat = await git(repo, ["diff", "--numstat", "-z", ...DIFF, ...range]);
  const raw = await git(repo, ["diff", "--raw", "-z", ...DIFF, ...range]);
  if (numstat.code !== 0 || raw.code !== 0) throw new ChangeError(CANT_READ);
  const links = /* @__PURE__ */ new Set();
  const parts = text(raw).split("\0");
  for (let i = 0; i + 1 < parts.length; i++) {
    const m = parts[i].match(/^:(\d+) (\d+) /);
    if (m) {
      if (LINK_MODES.has(m[1]) || LINK_MODES.has(m[2])) links.add(parts[i + 1]);
      i++;
    }
  }
  const out = [];
  for (const entry of text(numstat).split("\0")) {
    if (!entry) continue;
    const m = entry.match(/^(\S+)\t(\S+)\t([\s\S]+)$/);
    if (m && !links.has(m[3])) out.push({ path: m[3], binary: m[1] === "-" && m[2] === "-" });
  }
  return out;
}
async function diffText(repo, from, to) {
  const r = await git(repo, ["diff", ...DIFF, from, ...to ? [to] : [], "--"]);
  if (r.code !== 0) throw new ChangeError(CANT_READ);
  return text(r).split(/^(?=diff --git )/m).filter(
    (c) => !/^Binary files .* differ$/m.test(c) && !/^GIT binary patch$/m.test(c) && !/^(?:(?:old|new|deleted file|new file) mode|index \S+) (?:120000|160000)$/m.test(c) && !/^Subproject commit /m.test(c) && (c.trim() === "" || chunkPaths(c).length > 0 && !chunkPaths(c).some(isSecretPath))
  ).join("");
}
function newFileDiff(p, content) {
  let out = `diff --git a/${p} b/${p}
new file mode 100644
`;
  if (content === "") return out;
  const endsWithNewline = content.endsWith("\n");
  const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
  out += `--- /dev/null
+++ b/${p}
@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@
`;
  out += lines.map((l) => `+${l}
`).join("");
  if (!endsWithNewline) out += "\\ No newline at end of file\n";
  return out;
}
var tooLarge = (p) => `${p} is too large to review (over 5 MB).`;
async function readWorkingFile(root, p) {
  const abs = path2.join(root, p);
  let st;
  try {
    st = await fs2.lstat(abs);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return "skip";
  if (!st.isFile()) return null;
  try {
    const fh = await fs2.open(abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
      await fh.read(buf, 0, buf.length, 0);
      if (buf.includes(0)) return "skip";
    } finally {
      await fh.close();
    }
    if (st.size > MAX_BYTES) throw new ChangeError(tooLarge(p));
    return (await fs2.readFile(abs)).toString("utf8");
  } catch (err) {
    if (err instanceof ChangeError) throw err;
    return null;
  }
}
async function readHeadFile(repo, p) {
  const size = await git(repo, ["cat-file", "-s", `HEAD:${p}`]);
  if (size.code !== 0) return null;
  if (Number(text(size).trim()) > MAX_BYTES) throw new ChangeError(tooLarge(p));
  const r = await git(repo, ["show", `HEAD:${p}`]);
  if (r.code !== 0) return null;
  return r.stdout.subarray(0, SNIFF_BYTES).includes(0) ? "skip" : text(r);
}
async function isTextFile(abs) {
  const st = await fs2.lstat(abs);
  if (!st.isFile()) return false;
  const fh = await fs2.open(abs, "r");
  try {
    const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
    await fh.read(buf, 0, buf.length, 0);
    return !buf.includes(0);
  } finally {
    await fh.close();
  }
}
async function untrackedFiles(repo) {
  const r = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (r.code !== 0) throw new ChangeError(CANT_READ);
  const out = [];
  for (const p of text(r).split("\0")) {
    if (!p) continue;
    try {
      if (await isTextFile(path2.join(repo.root, p))) out.push(p);
    } catch {
    }
  }
  return out;
}
async function commitsSince(repo, base) {
  const r = await git(repo, ["rev-list", "--count", `${base}..HEAD`]);
  return r.code === 0 ? Number(text(r).trim()) : 0;
}
async function hasUncommitted(repo) {
  const r = await git(repo, ["status", "--porcelain", "-z"]);
  return r.code === 0 && r.stdout.length > 0;
}
async function availability(repo) {
  if ((await remotes(repo)).length === 0) return { all: NO_REMOTE, committed: NO_REMOTE, uncommitted: NO_REMOTE };
  let base;
  try {
    base = await mergeBase(repo);
  } catch (err) {
    if (!(err instanceof ChangeError)) throw err;
    return { all: err.message, committed: err.message, uncommitted: err.message };
  }
  const committed = await commitsSince(repo, base) > 0;
  const uncommitted = await hasUncommitted(repo);
  return {
    all: committed || uncommitted ? null : NOTHING,
    committed: committed ? null : NOTHING_COMMITTED,
    uncommitted: uncommitted ? null : NOTHING_UNCOMMITTED
  };
}
async function collectChanges(dir, scope) {
  if (!SCOPES.includes(scope)) throw new ChangeError(`Unknown scope "${scope}". Use all, committed or uncommitted.`);
  const repo = await openRepo(dir);
  const remoteList = await remotes(repo);
  if (remoteList.length === 0) throw new ChangeError(NO_REMOTE);
  const base = await mergeBase(repo);
  const reason = (await availability(repo))[scope];
  if (reason) throw new ChangeError(reason);
  let changed;
  let committedToo = [];
  let untracked = [];
  const fromHead = scope === "committed";
  if (scope === "committed") {
    changed = await changedPaths(repo, base, "HEAD");
  } else if (scope === "all") {
    changed = await changedPaths(repo, base);
    untracked = await untrackedFiles(repo);
  } else {
    changed = await changedPaths(repo, "HEAD");
    committedToo = await changedPaths(repo, base, "HEAD");
    untracked = await untrackedFiles(repo);
  }
  const leftOut = [
    ...new Set([...changed, ...committedToo].map((f) => f.path).concat(untracked).filter(isSecretPath))
  ].sort();
  untracked = untracked.filter((p) => !isSecretPath(p));
  const toSend = /* @__PURE__ */ new Set();
  for (const f of [...changed, ...committedToo]) if (!f.binary && !isSecretPath(f.path)) toSend.add(f.path);
  for (const p of untracked) toSend.add(p);
  if (toSend.size > MAX_FILES) throw new ChangeError(`Too many changed files to review at once (${MAX_FILES} at most).`);
  const longPath = [...toSend].find((p) => p.length > MAX_PATH);
  if (longPath) throw new ChangeError(`A file path is too long to review (over ${MAX_PATH} characters): ${longPath.slice(0, 60)}...`);
  const contents = /* @__PURE__ */ new Map();
  let diff = scope === "committed" ? await diffText(repo, base, "HEAD") : scope === "all" ? await diffText(repo, base) : await diffText(repo, "HEAD");
  for (const p of untracked) {
    const c = await readWorkingFile(repo.root, p);
    if (c === "skip" || c === null) {
      toSend.delete(p);
      continue;
    }
    contents.set(p, c);
    diff += newFileDiff(p, c);
  }
  if (diff.length > MAX_DIFF_CHARS) {
    throw new ChangeError(
      `These changes are too large to review (over ${MAX_DIFF_CHARS.toLocaleString("en-US")} characters of diff). Review fewer files at a time.`
    );
  }
  const files = [];
  for (const p of toSend) {
    let c = contents.get(p);
    if (c === void 0) {
      const read = fromHead ? await readHeadFile(repo, p) : await readWorkingFile(repo.root, p);
      if (read === "skip") continue;
      c = read;
    }
    files.push({ path: p, content: c });
  }
  if (diff.trim() === "" && files.length === 0) {
    throw new ChangeError(
      leftOut.length > 0 ? `${NOTHING}. Files that look like they hold secrets are never sent: ${leftOut.join(", ")}.` : NOTHING
    );
  }
  const input = { remotes: remoteList, scope, baseSha: base, diff, files };
  if (Buffer.byteLength(JSON.stringify(input), "utf8") > MAX_BYTES) {
    throw new ChangeError("These changes are too large to send for review (over 5 MB). Review fewer files at a time.");
  }
  return { root: repo.root, input, leftOut };
}
async function fingerprint(dir) {
  const repo = await openRepo(dir);
  const h = crypto2.createHash("sha256");
  const head = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  h.update(text(head));
  const diff = await git(repo, head.code === 0 ? ["diff", ...DIFF, "HEAD", "--"] : ["diff", ...DIFF, "--"]);
  h.update(diff.stdout);
  const others = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const p of text(others).split("\0").filter(Boolean).sort()) {
    h.update(`\0${p}\0`);
    try {
      const st = await fs2.stat(path2.join(repo.root, p));
      h.update(st.size > MAX_BYTES ? `${st.size}:${st.mtimeMs}` : await fs2.readFile(path2.join(repo.root, p)));
    } catch {
    }
  }
  const headSha = head.code === 0 ? text(head).trim() : null;
  return { root: repo.root, head: headSha, fingerprint: h.digest("hex") };
}

// src/review.js
import crypto3 from "node:crypto";

// src/config.js
var DEFAULT_API = "https://api.codzee.io";
var DEFAULT_WEB = "https://www.codzee.io";
function safeOrigin(value, fallback) {
  const raw = (value ?? "").trim();
  if (!raw) return fallback;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return fallback;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const okProtocol = url.protocol === "https:" || url.protocol === "http:" && local;
  if (!okProtocol || url.username || url.password || url.search || url.hash) return fallback;
  if (url.pathname !== "/" && url.pathname !== "") return fallback;
  return url.origin;
}
var API_URL = safeOrigin(process.env.CODZEE_API_URL, DEFAULT_API);
var WEB_URL = safeOrigin(process.env.CODZEE_WEB_URL, DEFAULT_WEB);
var SIGNIN_SCHEME = /^[a-z][a-z0-9+.-]{0,40}$/.test(process.env.CODZEE_SIGNIN_SCHEME ?? "") ? process.env.CODZEE_SIGNIN_SCHEME : "claude-code";
var VERSION = "1.1.3";

// src/api.js
var NOT_SIGNED_IN = "Not signed in to Codzee. Run /codzee:login to sign in.";
var UNREACHABLE = "Could not reach Codzee. Check your connection and try again.";
var UNEXPECTED = "Codzee sent an answer this version of the plugin does not understand. Update the plugin and try again.";
var SEVERITIES = /* @__PURE__ */ new Set(["critical", "major", "minor"]);
var isStr = (v) => typeof v === "string";
var isNum = (v) => typeof v === "number" && Number.isFinite(v);
var isLine = (v) => typeof v === "number" && Number.isInteger(v) && v >= 1;
var OWN = {
  0: UNREACHABLE,
  401: NOT_SIGNED_IN,
  413: "These changes are too large to send for review. Review fewer files at a time."
};
var NAMES_OTHER_APP = /\b(?:VS ?Code|vscode|extension)\b/i;
var CODE_EXPIRED = "That sign-in code is invalid or has expired. Codes work once, for 10 minutes. Run /codzee:login to get a new one.";
var ABOUT_THE_CODE = /expired|invalid|not valid|already used|used already|unknown code|link/i;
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
async function call(path3, { method = "GET", body, token, messages } = {}, parse) {
  const headers = { Accept: "application/json", "User-Agent": `codzee-claude-plugin/${VERSION}` };
  if (body !== void 0) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(API_URL + path3, {
      method,
      headers,
      body: body === void 0 ? void 0 : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(6e4)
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
    suggestion: f.suggestion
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
    findings
  };
}
var TOKEN_RE2 = /^czed_[A-Za-z0-9_-]{40,60}$/;
var pick = (d, ...keys) => {
  for (const k of keys) if (d && typeof d === "object" && d[k] !== void 0) return d[k];
  return void 0;
};
var clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
function codzeePage(value) {
  if (!isStr(value)) return null;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    const hosts = [new URL(WEB_URL).host, new URL(API_URL).host];
    if (!(url.protocol === "https:" || local && url.protocol === "http:")) return null;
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
    expiresIn: isNum(expiresIn) ? clamp(expiresIn, 60, 1800) : 600
  };
}
var api = {
  exchange: (code, deviceName) => call(
    "/api/editor/exchange",
    {
      method: "POST",
      body: { code, deviceName },
      messages: {
        400: { text: CODE_EXPIRED, unless: ABOUT_THE_CODE },
        404: { text: CODE_EXPIRED, unless: ABOUT_THE_CODE },
        410: CODE_EXPIRED
      }
    },
    (d) => isStr(d?.token) && /^czed_[A-Za-z0-9_-]{40,60}$/.test(d.token) ? { token: d.token } : null
  ),
  me: (token) => call("/api/editor/me", { token }, parseMe),
  revoke: (token) => call("/api/editor/token", { method: "DELETE", token }, (d) => d?.ok === true ? true : null),
  startReview: (token, input) => call(
    "/api/editor/reviews",
    { method: "POST", body: input, token },
    (d) => isStr(d?.id) && d.id !== "" ? { id: d.id } : null
  ),
  getReview: (token, id) => call(`/api/editor/reviews/${encodeURIComponent(id)}`, { token }, parseReview),
  deviceStart: (deviceName) => call(
    "/api/editor/device/start",
    { method: "POST", body: { deviceName, client: "claude-code" } },
    parseDeviceStart
  ),
  // Returns { state: "done", token } | "pending" | "slow_down" | "expired" | "denied" | "retry" | "error".
  async deviceToken(deviceCode) {
    const r = await call(
      "/api/editor/device/token",
      { method: "POST", body: { deviceCode } },
      (d2) => d2 && typeof d2 === "object" ? d2 : null
    );
    const d = r.ok ? r.value : r.data;
    const token = pick(d, "token", "access_token");
    if (r.ok && isStr(token) && TOKEN_RE2.test(token)) return { state: "done", token };
    const err = pick(d, "error", "status");
    if (err === "authorization_pending" || err === "pending") return { state: "pending" };
    if (err === "slow_down") return { state: "slow_down" };
    if (err === "expired_token" || err === "expired") return { state: "expired" };
    if (err === "access_denied" || err === "denied") return { state: "denied" };
    if (r.status === 0 || r.status === 429 || r.status >= 500) return { state: "retry", message: r.message };
    return { state: "error", message: r.ok ? UNEXPECTED : r.message };
  }
};
var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
function usageLine(me) {
  if (!me) return null;
  const d = new Date(me.resetsAt);
  const resets = Number.isNaN(d.getTime()) ? "" : `, resets ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
  return `${me.left} of ${me.limit} editor reviews left this month${resets}`;
}

// src/review.js
var POLL_MS = 5e3;
var NETWORK_RETRIES = 6;
var RATE_LIMIT_WAIT_MS = 1e4;
var ReviewError = class extends Error {
};
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
var hashInput = (input) => crypto3.createHash("sha256").update(JSON.stringify(input)).digest("hex");
function requireToken() {
  const token = getToken();
  if (!token) throw new ReviewError(NOT_SIGNED_IN);
  return token;
}
async function getUsage(token) {
  const me = await api.me(token);
  if (!me.ok) throw new ReviewError(me.message);
  return me.value;
}
async function waitForReview(token, id, maxWaitMs) {
  const start = Date.now();
  let failures = 0;
  while (Date.now() - start < maxWaitMs) {
    await sleep(POLL_MS);
    const r = await api.getReview(token, id);
    if (r.ok) {
      failures = 0;
      if (r.value.status !== "running") return r.value;
      continue;
    }
    if (r.status === 429) {
      await sleep(RATE_LIMIT_WAIT_MS);
      continue;
    }
    if (r.status === 0 && ++failures < NETWORK_RETRIES) continue;
    throw new ReviewError(r.message);
  }
  return { status: "running", summary: null, message: null, findings: [] };
}
function record(root, scope, id, inputHash, review, leftOut) {
  const rec = {
    id,
    scope,
    inputHash,
    status: review.status,
    summary: review.summary,
    message: review.message,
    findings: review.findings,
    leftOut
  };
  saveLastReview(root, rec);
  return rec;
}
async function runReview({ dir, scope, maxWaitMs }) {
  const token = requireToken();
  const { root, input, leftOut } = await collectChanges(dir, scope);
  const inputHash = hashInput(input);
  const last = getLastReview(root);
  if (last && last.inputHash === inputHash) {
    if (last.status === "done") {
      const usage2 = await getUsage(token).catch(() => null);
      return { review: last, usage: usage2, usageText: usageLine(usage2), cached: true };
    }
    if (last.status === "running") {
      const review2 = await waitForReview(token, last.id, maxWaitMs);
      const rec2 = record(root, scope, last.id, inputHash, review2, leftOut);
      const usage2 = await getUsage(token).catch(() => null);
      return { review: rec2, usage: usage2, usageText: usageLine(usage2), cached: false };
    }
  }
  const before = await getUsage(token);
  if (before.left <= 0) {
    throw new ReviewError(`No editor reviews left. ${usageLine(before)}.`);
  }
  const started = await api.startReview(token, input);
  if (!started.ok) throw new ReviewError(started.message);
  const id = started.value.id;
  saveLastReview(root, { id, scope, inputHash, status: "running", findings: [], leftOut });
  const review = await waitForReview(token, id, maxWaitMs);
  const rec = record(root, scope, id, inputHash, review, leftOut);
  const usage = await getUsage(token).catch(() => null);
  return { review: rec, usage, usageText: usageLine(usage), cached: false };
}
var ORDER = { critical: 0, major: 1, minor: 2 };
function sortFindings(findings) {
  return [...findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
}
function countBySeverity(findings) {
  const c = { critical: 0, major: 0, minor: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}
function findingLine(f) {
  const where = f.startLine && f.startLine !== f.line ? `${f.file}:${f.startLine}-${f.line}` : `${f.file}:${f.line}`;
  const firstLine = f.body.split("\n")[0].slice(0, 200);
  return `- [${f.severity}] ${where} (${f.category}) ${firstLine}`;
}

// src/hook.js
var WAIT_MS = Math.min(Number(process.env.CODZEE_FINISH_WAIT_MS) || 12e4, 17e4);
var MAX_LISTED = 15;
var EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data);
  } catch {
    return {};
  }
}
var say = (obj) => new Promise((resolve) => process.stdout.write(JSON.stringify(obj), resolve));
async function main() {
  const event = process.argv[2];
  const input = await readStdin();
  if (!getToken()) return;
  const cwd = input.cwd || process.cwd();
  let root;
  try {
    root = (await openRepo(cwd)).root;
  } catch {
    return;
  }
  if (!getSettings(root).reviewOnFinish) return;
  const session = input.session_id;
  if (event === "prompt") {
    const snap2 = await fingerprint(cwd);
    saveTurn(session, { root: snap2.root, fingerprint: snap2.fingerprint, head: snap2.head, edited: false, ranBash: false });
    return;
  }
  const turn = getTurn(session);
  if (!turn || turn.root !== root) return;
  if (event === "tool") {
    const name = input.tool_name;
    if (EDIT_TOOLS.has(name)) turn.edited = true;
    else if (name === "Bash") turn.ranBash = true;
    else return;
    saveTurn(session, turn);
    return;
  }
  if (event !== "stop" || input.stop_hook_active) return;
  if (!turn.edited && !turn.ranBash) return;
  const snap = await fingerprint(cwd);
  if (snap.fingerprint === turn.fingerprint) return;
  saveTurn(session, { ...turn, fingerprint: snap.fingerprint, head: snap.head, edited: false, ranBash: false });
  const committedDuringTask = turn.head && snap.head && turn.head !== snap.head;
  const scope = committedDuringTask ? "all" : "uncommitted";
  let result;
  try {
    result = await runReview({ dir: cwd, scope, maxWaitMs: WAIT_MS });
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (msg.startsWith(NOTHING) || msg === "No uncommitted changes") return;
    await say({ systemMessage: `Codzee review on finish skipped: ${msg}` });
    return;
  }
  const { review, usageText, cached } = result;
  if (cached) return;
  const left = usageText ? `
${usageText}.` : "";
  const what = committedDuringTask ? "this task's changes and commits" : "this task's changes";
  if (review.status === "running") {
    await say({
      systemMessage: `Codzee is still reviewing ${what} (review ${review.id}). Run /codzee:fix ${review.id} in a minute to see the findings.${left}`
    });
    return;
  }
  if (review.status === "failed") {
    await say({ systemMessage: `Codzee review failed: ${review.message ?? "unknown error"}. A failed review is not counted.${left}` });
    return;
  }
  const findings = sortFindings(review.findings);
  const c = countBySeverity(findings);
  if (findings.length === 0) {
    await say({ systemMessage: `Codzee reviewed ${what}: no issues found.${left}` });
    return;
  }
  const listed = findings.slice(0, MAX_LISTED).map(findingLine).join("\n");
  const more = findings.length > MAX_LISTED ? `
\u2026and ${findings.length - MAX_LISTED} more.` : "";
  const fixHint = c.critical + c.major > 0 ? `Run /codzee:fix ${review.id} to fix the critical and major ones.` : `Run /codzee:fix ${review.id} minor to fix them.`;
  await say({
    systemMessage: `Codzee reviewed ${what} (review ${review.id}): ${c.critical} critical, ${c.major} major, ${c.minor} minor
${listed}${more}
${fixHint}${left}`
  });
}
main().catch(() => {
}).finally(() => process.exit(0));
