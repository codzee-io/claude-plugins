// Hooks for "review on finish" (off by default; can be turned on per repository).
//
//   node hook.js prompt   UserPromptSubmit: remember the code (and HEAD) when a task starts.
//   node hook.js tool     PostToolUse: remember that Claude itself edited files or ran a command.
//   node hook.js stop     Stop: if Claude changed code during the task, run ONE Codzee review
//                         and show the findings to the user, with the reviews left.
//
// Never reviews after each edit, never for a task in which only the user changed files,
// never twice for the same changes, and never blocks Claude. Prints nothing unless it
// has something to report.
import { getSettings, getToken, getTurn, saveTurn } from "./store.js";
import { fingerprint, openRepo, NOTHING } from "./changes.js";
import { runReview, sortFindings, countBySeverity, findingLine } from "./review.js";

// How long the end of a task may wait for the review. After that the user is told
// the review is still running and how to see it later. hooks.json allows 180 s.
const WAIT_MS = Math.min(Number(process.env.CODZEE_FINISH_WAIT_MS) || 120_000, 170_000);
const MAX_LISTED = 15;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

async function readStdin() {
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  try {
    return JSON.parse(data);
  } catch {
    return {};
  }
}

// Wait for the write to flush: on macOS a pipe write can still be pending at exit.
const say = (obj) => new Promise((resolve) => process.stdout.write(JSON.stringify(obj), resolve));

async function main() {
  const event = process.argv[2];
  const input = await readStdin();
  if (!getToken()) return;

  const cwd = input.cwd || process.cwd();
  let root;
  try {
    root = (await openRepo(cwd)).root;
  } catch {
    return; // not a git repository, or git missing: nothing to do
  }
  if (!getSettings(root).reviewOnFinish) return;

  const session = input.session_id;

  if (event === "prompt") {
    const snap = await fingerprint(cwd);
    saveTurn(session, { root: snap.root, fingerprint: snap.fingerprint, head: snap.head, edited: false, ranBash: false });
    return; // stdout must stay empty: it would be added to Claude's context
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

  // Only a task in which Claude edited files or ran commands, and the code changed.
  if (!turn.edited && !turn.ranBash) return;
  const snap = await fingerprint(cwd);
  if (snap.fingerprint === turn.fingerprint) return;
  saveTurn(session, { ...turn, fingerprint: snap.fingerprint, head: snap.head, edited: false, ranBash: false });

  // Commits made during the task are only in "all"; otherwise the uncommitted changes.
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
  if (cached) return; // these exact changes were already reviewed and reported
  const left = usageText ? `\n${usageText}.` : "";
  const what = committedDuringTask ? "this task's changes and commits" : "this task's changes";

  if (review.status === "running") {
    await say({
      systemMessage: `Codzee is still reviewing ${what} (review ${review.id}). Run /codzee:fix ${review.id} in a minute to see the findings.${left}`,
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

  // Shown to the user only. Claude is not made to continue: the user decides
  // whether to fix, and /codzee:fix reads this review without using another one.
  const listed = findings.slice(0, MAX_LISTED).map(findingLine).join("\n");
  const more = findings.length > MAX_LISTED ? `\n…and ${findings.length - MAX_LISTED} more.` : "";
  const fixHint =
    c.critical + c.major > 0
      ? `Run /codzee:fix ${review.id} to fix the critical and major ones.`
      : `Run /codzee:fix ${review.id} minor to fix them.`;
  await say({
    systemMessage:
      `Codzee reviewed ${what} (review ${review.id}): ` +
      `${c.critical} critical, ${c.major} major, ${c.minor} minor\n${listed}${more}\n${fixHint}${left}`,
  });
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
