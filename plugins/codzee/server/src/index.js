// Codzee MCP server for Claude Code.
// Signs in through the browser: device sign-in (confirm a short code on codzee.io; nothing
// pasted back) where Codzee supports it, otherwise a one-time code pasted into Claude Code.
// Runs editor reviews, which are limited per developer per month.
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { WEB_URL, SIGNIN_SCHEME, CLIENT_NAME, VERSION } from "./config.js";
import { api, usageLine, DEVICE_UNSUPPORTED } from "./api.js";
import { openRepo, SCOPES } from "./changes.js";
import {
  getToken,
  setToken,
  clearToken,
  getSettings,
  updateSettings,
  getLastReview,
  getPendingSignIn,
  savePendingSignIn,
  clearPendingSignIn,
} from "./store.js";
import {
  runReview,
  waitForReview,
  requireToken,
  getUsage,
  sortFindings,
  countBySeverity,
  ReviewError,
} from "./review.js";
import { ChangeError } from "./changes.js";
import { saveLastReview } from "./store.js";

const TOOL_WAIT_MS = 4 * 60_000; // keep each tool call under ~4 minutes; get_review continues after
const CODE_RE = /^[A-Za-z0-9_-]{20,200}$/;

const text = (value) => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message) => ({ isError: true, content: [{ type: "text", text: message }] });

function handle(fn) {
  return async (args) => {
    try {
      return text(await fn(args ?? {}));
    } catch (err) {
      if (err instanceof ReviewError || err instanceof ChangeError) return fail(err.message);
      return fail(`Unexpected error: ${err?.message ?? err}`);
    }
  };
}

function openBrowser(url) {
  // CODZEE_OPEN_BROWSER=0: never open a browser (SSH sessions, headless machines, tests).
  if (process.env.CODZEE_OPEN_BROWSER === "0") return false;
  try {
    // On Windows, never go through cmd: it treats the "&" in the URL as a command separator
    // and would open a cut-off address. rundll32 hands the whole URL to the default browser.
    const [cmd, args] =
      process.platform === "darwin"
        ? ["open", [url]]
        : process.platform === "win32"
          ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
          : ["xdg-open", [url]];
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Accepts the bare code, or a link that carries ?code=...
function parseCode(input) {
  const trimmed = String(input ?? "").trim();
  let code = trimmed;
  const q = trimmed.indexOf("?");
  if (q >= 0) code = new URLSearchParams(trimmed.slice(q + 1)).get("code") ?? "";
  return CODE_RE.test(code) ? code : null;
}

function reviewResult({ review, usageText, cached }) {
  const findings = sortFindings(review.findings ?? []);
  return {
    review_id: review.id,
    status: review.status,
    scope: review.scope,
    reused_previous_review: cached || undefined,
    note: cached
      ? "These changes were already reviewed, so the earlier result is shown and no review was used."
      : review.status === "running"
        ? "The review is still running. Call get_review in a minute to get the result."
        : undefined,
    summary: review.summary,
    message: review.message,
    counts: countBySeverity(findings),
    findings,
    files_left_out_as_secrets: review.leftOut?.length ? review.leftOut : undefined,
    reviews_left: usageText ?? "unknown",
  };
}

const server = new McpServer({ name: "codzee", version: VERSION });

// Sign-in ------------------------------------------------------------------
const SIGN_IN_WAIT_MS = 4 * 60_000; // per wait_for_sign_in call; call again to keep waiting
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deviceName = () => `${CLIENT_NAME} on ${os.hostname()}`.slice(0, 100);

async function signedInResult(token) {
  const me = await getUsage(token).catch(() => null);
  return {
    signed_in: true,
    workspace: me?.workspace,
    login: me?.login,
    device_name: deviceName(),
    reviews_left: usageLine(me),
  };
}

// Someone could start a sign-in and send another person the link with their code: if that person
// clicked Connect, the sender's Claude Code would be signed in to their workspace.
const SHARE_WARNING = "Never share this code or link with anyone. Codzee will never send you one.";

server.registerTool(
  "sign_in",
  {
    title: "Start Codzee sign-in",
    description:
      "Start signing in to Codzee and open the sign-in page in the browser. " +
      "If the result's method is 'device': show the user the url and user_code, then call wait_for_sign_in right away (nothing is pasted back). " +
      "If the method is 'code': ask the user to sign in, copy the one-time code the page shows and paste it here, then call finish_sign_in with it.",
    inputSchema: {},
  },
  handle(async () => {
    const already = getToken() ? true : undefined;

    // Device sign-in: the user confirms a short code on codzee.io.
    const start = await api.deviceStart(deviceName());
    if (start.ok) {
      const d = start.value;
      const url = d.verificationUriComplete || d.verificationUri;
      savePendingSignIn({
        deviceCode: d.deviceCode,
        userCode: d.userCode,
        url,
        interval: d.interval,
        expiresAt: Date.now() + d.expiresIn * 1000,
      });
      return {
        method: "device",
        url,
        user_code: d.userCode,
        browser_opened: openBrowser(url),
        expires_in_minutes: Math.round(d.expiresIn / 60),
        warning: SHARE_WARNING,
        next_step: `Tell the user: open ${url}, check that the code shown there is ${d.userCode}, and click Connect. Also tell them: ${SHARE_WARNING} Then call wait_for_sign_in.`,
        already_signed_in: already,
      };
    }
    if (!DEVICE_UNSUPPORTED.has(start.status)) throw new ReviewError(start.message);

    // This Codzee has no device sign-in yet: one-time code pasted into Claude Code.
    clearPendingSignIn();
    const state = crypto.randomBytes(32).toString("base64url");
    const url = `${WEB_URL}/editor/connect?${new URLSearchParams({ state, scheme: SIGNIN_SCHEME })}`;
    return {
      method: "code",
      url,
      browser_opened: openBrowser(url),
      next_step:
        "Sign in on the Codzee page, choose the workspace and click Connect, then copy the sign-in code it shows. The code works once, for 10 minutes. Paste it here.",
      already_signed_in: already,
    };
  })
);

server.registerTool(
  "wait_for_sign_in",
  {
    title: "Wait for Codzee sign-in",
    description:
      "After sign_in returned method 'device': wait until the user clicks Connect on the Codzee page, then finish signing in. " +
      "Waits up to 4 minutes per call; if the result's status is 'waiting', call it again.",
    inputSchema: {},
  },
  handle(async () => {
    const pending = getPendingSignIn();
    if (!pending) throw new ReviewError("No sign-in is in progress, or it expired. Run /codzee:login to start again.");
    let interval = pending.interval * 1000;
    let retries = 0;
    const until = Math.min(Date.now() + SIGN_IN_WAIT_MS, pending.expiresAt);
    while (Date.now() < until) {
      await sleep(interval);
      const r = await api.deviceToken(pending.deviceCode);
      if (r.state === "done") {
        setToken(r.token);
        clearPendingSignIn();
        return await signedInResult(r.token);
      }
      if (r.state === "pending") continue;
      if (r.state === "slow_down") {
        interval += 5000;
        continue;
      }
      if (r.state === "expired") {
        clearPendingSignIn();
        throw new ReviewError("The sign-in code expired before it was confirmed. Run /codzee:login to get a new one.");
      }
      if (r.state === "denied") {
        clearPendingSignIn();
        throw new ReviewError("The sign-in was cancelled on the Codzee page. Run /codzee:login to try again.");
      }
      if (r.state === "retry" && ++retries < 6) continue;
      throw new ReviewError(r.message);
    }
    if (Date.now() >= pending.expiresAt) {
      clearPendingSignIn();
      throw new ReviewError("The sign-in code expired before it was confirmed. Run /codzee:login to get a new one.");
    }
    return {
      status: "waiting",
      url: pending.url,
      user_code: pending.userCode,
      next_step: "Still waiting for Connect on the Codzee page. Call wait_for_sign_in again.",
    };
  })
);

server.registerTool(
  "finish_sign_in",
  {
    title: "Finish Codzee sign-in",
    description: "Only when sign_in returned method 'code': exchange the one-time sign-in code the user pasted for this computer's sign-in. The token is stored locally and never shown.",
    inputSchema: { code: z.string().min(1).describe("The sign-in code (or the full link) shown on the Codzee page") },
  },
  handle(async ({ code }) => {
    const parsed = parseCode(code);
    if (!parsed) throw new ReviewError("That doesn't look like a Codzee sign-in code. Copy it again from the Codzee page.");
    const res = await api.exchange(parsed, deviceName());
    if (!res.ok) throw new ReviewError(res.message);
    setToken(res.value.token);
    clearPendingSignIn();
    return await signedInResult(res.value.token);
  })
);

server.registerTool(
  "sign_out",
  {
    title: "Sign out of Codzee",
    description: "End this computer's Codzee sign-in, on Codzee and locally.",
    inputSchema: {},
  },
  handle(async () => {
    const token = getToken();
    let note;
    if (token) {
      const r = await api.revoke(token);
      if (!r.ok && r.status !== 401)
        note = "Signed out on this computer, but Codzee couldn't be reached to end the sign-in. Revoke it in Codzee settings if needed.";
    }
    clearToken();
    return { signed_out: true, note };
  })
);

// Status and settings --------------------------------------------------------
const PATH_ARG = z
  .string()
  .optional()
  .describe("Absolute path inside the repository; defaults to the current working directory");

// The repository root for a path, or null when it isn't inside a git repository.
async function repoRoot(path) {
  try {
    return (await openRepo(path || process.cwd())).root;
  } catch {
    return null;
  }
}

function describeSettings(settings, root) {
  return {
    repository: root ?? "(not in a git repository: showing the settings for all repositories)",
    autoReview: settings.autoReview,
    reviewOnFinish: settings.reviewOnFinish,
    set_for: settings.source,
  };
}

server.registerTool(
  "status",
  {
    title: "Codzee status",
    description: "Show the Codzee account, how many editor reviews are left this month, and the plugin settings for this repository. Does not use a review.",
    inputSchema: { path: PATH_ARG },
  },
  handle(async ({ path }) => {
    const token = getToken();
    const root = await repoRoot(path);
    const settings = describeSettings(getSettings(root), root);
    if (!token) return { signed_in: false, next_step: "Run /codzee:login to sign in.", settings };
    const me = await getUsage(token);
    return {
      signed_in: true,
      workspace: me.workspace,
      login: me.login,
      used: me.used,
      limit: me.limit,
      left: me.left,
      resets_at: me.resetsAt,
      reviews_left: usageLine(me),
      settings,
    };
  })
);

server.registerTool(
  "get_settings",
  {
    title: "Get Codzee settings",
    description:
      "Read the plugin settings for this repository: autoReview (Claude may start a Codzee review by itself) and reviewOnFinish (review once when a task in which Claude changed code finishes). Both are off by default. set_for says whether each value comes from this repository, all repositories, or the default.",
    inputSchema: { path: PATH_ARG },
  },
  handle(async ({ path }) => {
    const root = await repoRoot(path);
    return describeSettings(getSettings(root), root);
  })
);

server.registerTool(
  "update_settings",
  {
    title: "Change Codzee settings",
    description:
      "Turn autoReview and/or reviewOnFinish on or off, for this repository (default) or, with everywhere: true, for all repositories. A repository's own setting wins over the all-repositories one. Only call this when the user asks to change a setting.",
    inputSchema: {
      autoReview: z.boolean().optional(),
      reviewOnFinish: z.boolean().optional(),
      everywhere: z.boolean().default(false).describe("true = all repositories; false = only this repository"),
      path: PATH_ARG,
    },
  },
  handle(async ({ autoReview, reviewOnFinish, everywhere = false, path }) => {
    const root = everywhere ? null : await repoRoot(path);
    if (!everywhere && !root) {
      throw new ReviewError("This folder isn't inside a git repository. Use everywhere: true to change the setting for all repositories.");
    }
    const updated = updateSettings({ autoReview, reviewOnFinish }, root);
    const here = await repoRoot(path);
    return {
      changed_for: everywhere ? "all repositories" : root,
      settings: describeSettings(here ? getSettings(here) : updated, here),
      note: "Each review uses one of the developer's monthly editor reviews (the limit comes from the account; status shows it).",
    };
  })
);

// Reviews ----------------------------------------------------------------
server.registerTool(
  "review_changes",
  {
    title: "Review local changes with Codzee",
    description:
      "Send the local git changes to Codzee for review. USES ONE of the developer's limited monthly editor reviews (unless the same changes were already reviewed). " +
      "Set trigger to 'user' only when the user explicitly asked for a Codzee review (for example ran /codzee:review); otherwise use 'auto', which is refused unless the user turned autoReview on. " +
      "Review at most once per task, after all changes are made, never after each edit. " +
      "Files that look like they hold secrets (.env, *.pem, *.key, id_rsa, .npmrc, credentials.json, ...), binaries and symlinks are never sent; the result lists them in files_left_out_as_secrets.",
    inputSchema: {
      path: z.string().optional().describe("Absolute path inside the repository; defaults to the current working directory"),
      scope: z.enum(SCOPES).default("all").describe("all = everything since the branch left the default branch; committed = commits on the branch; uncommitted = staged, unstaged and new files"),
      trigger: z.enum(["user", "auto"]).default("auto"),
    },
  },
  handle(async ({ path, scope = "all", trigger = "auto" }) => {
    if (trigger === "auto" && !getSettings(await repoRoot(path)).autoReview) {
      throw new ReviewError(
        "Automatic Codzee reviews are off, to save the monthly review limit. Don't start a Codzee review now. " +
          "Tell the user they can run /codzee:review, or turn automatic reviews on for this repository with /codzee:settings auto-review on."
      );
    }
    const result = await runReview({ dir: path || process.cwd(), scope, maxWaitMs: TOOL_WAIT_MS });
    return reviewResult(result);
  })
);

server.registerTool(
  "get_review",
  {
    title: "Get a Codzee review",
    description: "Get the findings of a Codzee review: by ID, or the latest review of this repository. Does not use a review.",
    inputSchema: {
      review_id: z.string().optional(),
      path: z.string().optional().describe("Absolute path inside the repository; defaults to the current working directory"),
    },
  },
  handle(async ({ review_id, path }) => {
    const token = requireToken();
    const { root } = await openRepo(path || process.cwd());
    const last = getLastReview(root);
    const id = review_id || last?.id;
    if (!id) throw new ReviewError("No Codzee review yet for this repository. Run /codzee:review first.");

    let review;
    if (last && last.id === id && last.status === "done") {
      review = last;
    } else {
      const r = await api.getReview(token, id);
      if (!r.ok) throw new ReviewError(r.message);
      review = r.value.status === "running" ? await waitForReview(token, id, TOOL_WAIT_MS) : r.value;
      review = { ...review, id, scope: last?.id === id ? last.scope : undefined, leftOut: last?.id === id ? last.leftOut : [] };
      if (last && last.id === id) saveLastReview(root, { ...last, ...review });
    }
    const usage = await getUsage(token).catch(() => null);
    return reviewResult({ review, usageText: usageLine(usage), cached: false });
  })
);

await server.connect(new StdioServerTransport());
