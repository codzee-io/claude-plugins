// Runs one editor review end to end, guarding the monthly limit:
// - refuses when no reviews are left,
// - never spends a review on changes that were already reviewed,
// - reports how many reviews are left afterwards.
import crypto from "node:crypto";
import { api, usageLine, NOT_SIGNED_IN } from "./api.js";
import { collectChanges } from "./changes.js";
import { getToken, getLastReview, saveLastReview } from "./store.js";

const POLL_MS = 5_000;
const NETWORK_RETRIES = 6;
const RATE_LIMIT_WAIT_MS = 10_000;

export class ReviewError extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hashInput = (input) => crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex");

export function requireToken() {
  const token = getToken();
  if (!token) throw new ReviewError(NOT_SIGNED_IN);
  return token;
}

export async function getUsage(token) {
  const me = await api.me(token);
  if (!me.ok) throw new ReviewError(me.message);
  return me.value;
}

// Poll until the review is done or failed, or until maxWaitMs passes.
export async function waitForReview(token, id, maxWaitMs) {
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
    leftOut,
  };
  saveLastReview(root, rec);
  return rec;
}

/**
 * Review the changes in `dir`.
 * Returns { review, usage, usageText, cached } where review is the saved record.
 */
export async function runReview({ dir, scope, maxWaitMs }) {
  const token = requireToken();
  const { root, input, leftOut } = await collectChanges(dir, scope);
  const inputHash = hashInput(input);

  // Same changes as the last review: reuse it, don't spend another review.
  const last = getLastReview(root);
  if (last && last.inputHash === inputHash) {
    if (last.status === "done") {
      const usage = await getUsage(token).catch(() => null);
      return { review: last, usage, usageText: usageLine(usage), cached: true };
    }
    if (last.status === "running") {
      const review = await waitForReview(token, last.id, maxWaitMs);
      const rec = record(root, scope, last.id, inputHash, review, leftOut);
      const usage = await getUsage(token).catch(() => null);
      return { review: rec, usage, usageText: usageLine(usage), cached: false };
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

const ORDER = { critical: 0, major: 1, minor: 2 };

export function sortFindings(findings) {
  return [...findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
}

export function countBySeverity(findings) {
  const c = { critical: 0, major: 0, minor: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

export function findingLine(f) {
  const where = f.startLine && f.startLine !== f.line ? `${f.file}:${f.startLine}-${f.line}` : `${f.file}:${f.line}`;
  const firstLine = f.body.split("\n")[0].slice(0, 200);
  return `- [${f.severity}] ${where} (${f.category}) ${firstLine}`;
}
