// Collects local git changes for a Codzee editor review: the chosen scope, with
// secret-looking files, binaries and symlinks left out, within Codzee's size limits.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const MAX_DIFF_CHARS = 400_000;
const MAX_FILES = 300;
const MAX_PATH = 500;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REMOTES = 5;
const SNIFF_BYTES = 8000;

const NO_REMOTE = "This folder has no git remote";
const NO_DEFAULT_BRANCH = "Couldn't find the remote's default branch. Run git fetch and try again.";
const SHALLOW = "This is a shallow clone. Run git fetch --unshallow and try again.";
const NOT_REPO = "This folder isn't inside a git repository.";
const NO_COMMITS = "This repository has no commits yet.";
const NO_GIT = "Git isn't installed or isn't on your PATH.";
const CANT_READ = "Couldn't read your changes from git.";
export const NOTHING = "No changes to review";
const NOTHING_UNCOMMITTED = "No uncommitted changes";
const NOTHING_COMMITTED = "No commits on this branch yet";

export const SCOPES = ["all", "committed", "uncommitted"];

export class ChangeError extends Error {}

const PRE = ["-c", "core.quotepath=off", "-c", "color.ui=false", "-c", "core.fsmonitor=false", "--no-pager"];
const DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"];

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
          stderr: stderr ? stderr.toString("utf8") : err.message,
        });
      }
    );
  });
}

const git = (repo, args) => rawGit(args, repo.root);
const text = (r) => r.stdout.toString("utf8");

export async function openRepo(dir) {
  const r = await rawGit(["rev-parse", "--show-toplevel"], dir);
  if (r.code !== 0) throw new ChangeError(NOT_REPO);
  return { root: text(r).trim() };
}

// Remote addresses without any user, password or token in them.
const stripCredentials = (url) => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1").replace(/[?#].*$/, "");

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

// Files that look like they hold secrets are never sent.
const SECRET_EXT = /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/;
const SECRET_NAMES = new Set([
  "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".envrc", ".npmrc", ".pypirc", ".netrc",
  ".git-credentials", ".htpasswd", "credentials", "credentials.json",
]);
const ENV_FILE = /^\.env(?:\..+)?$/;
const SAFE_ENV = /\.(?:example|sample|template|dist|defaults?)$/;

export function isSecretPath(p) {
  const name = (p.split("/").pop() ?? "").toLowerCase();
  if (ENV_FILE.test(name)) return !SAFE_ENV.test(name);
  return SECRET_NAMES.has(name) || SECRET_EXT.test(name);
}

function chunkPaths(chunk) {
  const m = chunk.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/m);
  return m ? [m[1], m[2]] : [];
}

const LINK_MODES = new Set(["120000", "160000"]);

// Changed paths between two points, without symlinks and submodules.
async function changedPaths(repo, from, to) {
  const range = [from, ...(to ? [to] : []), "--"];
  const numstat = await git(repo, ["diff", "--numstat", "-z", ...DIFF, ...range]);
  const raw = await git(repo, ["diff", "--raw", "-z", ...DIFF, ...range]);
  if (numstat.code !== 0 || raw.code !== 0) throw new ChangeError(CANT_READ);
  const links = new Set();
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
  const r = await git(repo, ["diff", ...DIFF, from, ...(to ? [to] : []), "--"]);
  if (r.code !== 0) throw new ChangeError(CANT_READ);
  return text(r)
    .split(/^(?=diff --git )/m)
    .filter(
      (c) =>
        !/^Binary files .* differ$/m.test(c) &&
        !/^GIT binary patch$/m.test(c) &&
        !/^(?:(?:old|new|deleted file|new file) mode|index \S+) (?:120000|160000)$/m.test(c) &&
        !/^Subproject commit /m.test(c) &&
        (c.trim() === "" || (chunkPaths(c).length > 0 && !chunkPaths(c).some(isSecretPath)))
    )
    .join("");
}

function newFileDiff(p, content) {
  let out = `diff --git a/${p} b/${p}\nnew file mode 100644\n`;
  if (content === "") return out;
  const endsWithNewline = content.endsWith("\n");
  const lines = (endsWithNewline ? content.slice(0, -1) : content).split("\n");
  out += `--- /dev/null\n+++ b/${p}\n@@ -0,0 +1${lines.length === 1 ? "" : `,${lines.length}`} @@\n`;
  out += lines.map((l) => `+${l}\n`).join("");
  if (!endsWithNewline) out += "\\ No newline at end of file\n";
  return out;
}

const tooLarge = (p) => `${p} is too large to review (over 5 MB).`;

async function readWorkingFile(root, p) {
  const abs = path.join(root, p);
  let st;
  try {
    st = await fs.lstat(abs);
  } catch {
    return null;
  }
  if (st.isSymbolicLink()) return "skip";
  if (!st.isFile()) return null;
  try {
    const fh = await fs.open(abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(SNIFF_BYTES, st.size));
      await fh.read(buf, 0, buf.length, 0);
      if (buf.includes(0)) return "skip";
    } finally {
      await fh.close();
    }
    if (st.size > MAX_BYTES) throw new ChangeError(tooLarge(p));
    return (await fs.readFile(abs)).toString("utf8");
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
  const st = await fs.lstat(abs);
  if (!st.isFile()) return false;
  const fh = await fs.open(abs, "r");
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
      if (await isTextFile(path.join(repo.root, p))) out.push(p);
    } catch {}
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

// For each scope: null when there is something to review, otherwise the reason.
async function availability(repo) {
  if ((await remotes(repo)).length === 0) return { all: NO_REMOTE, committed: NO_REMOTE, uncommitted: NO_REMOTE };
  let base;
  try {
    base = await mergeBase(repo);
  } catch (err) {
    if (!(err instanceof ChangeError)) throw err;
    return { all: err.message, committed: err.message, uncommitted: err.message };
  }
  const committed = (await commitsSince(repo, base)) > 0;
  const uncommitted = await hasUncommitted(repo);
  return {
    all: committed || uncommitted ? null : NOTHING,
    committed: committed ? null : NOTHING_COMMITTED,
    uncommitted: uncommitted ? null : NOTHING_UNCOMMITTED,
  };
}

/**
 * Build the review request for `scope` in the repository containing `dir`.
 * Returns { root, input, leftOut } where input is the POST /api/editor/reviews body.
 */
export async function collectChanges(dir, scope) {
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
    ...new Set([...changed, ...committedToo].map((f) => f.path).concat(untracked).filter(isSecretPath)),
  ].sort();
  untracked = untracked.filter((p) => !isSecretPath(p));

  const toSend = new Set();
  for (const f of [...changed, ...committedToo]) if (!f.binary && !isSecretPath(f.path)) toSend.add(f.path);
  for (const p of untracked) toSend.add(p);
  if (toSend.size > MAX_FILES) throw new ChangeError(`Too many changed files to review at once (${MAX_FILES} at most).`);
  const longPath = [...toSend].find((p) => p.length > MAX_PATH);
  if (longPath) throw new ChangeError(`A file path is too long to review (over ${MAX_PATH} characters): ${longPath.slice(0, 60)}...`);

  const contents = new Map();
  let diff =
    scope === "committed"
      ? await diffText(repo, base, "HEAD")
      : scope === "all"
        ? await diffText(repo, base)
        : await diffText(repo, "HEAD");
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
    if (c === undefined) {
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

/**
 * A cheap fingerprint of the working tree (HEAD, tracked changes, untracked files), plus HEAD itself.
 * Used only to tell whether a task changed anything; nothing is sent anywhere.
 */
export async function fingerprint(dir) {
  const repo = await openRepo(dir);
  const h = crypto.createHash("sha256");
  const head = await git(repo, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  h.update(text(head));
  const diff = await git(repo, head.code === 0 ? ["diff", ...DIFF, "HEAD", "--"] : ["diff", ...DIFF, "--"]);
  h.update(diff.stdout);
  const others = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"]);
  for (const p of text(others).split("\0").filter(Boolean).sort()) {
    h.update(`\0${p}\0`);
    try {
      const st = await fs.stat(path.join(repo.root, p));
      h.update(st.size > MAX_BYTES ? `${st.size}:${st.mtimeMs}` : await fs.readFile(path.join(repo.root, p)));
    } catch {}
  }
  const headSha = head.code === 0 ? text(head).trim() : null;
  return { root: repo.root, head: headSha, fingerprint: h.digest("hex") };
}
