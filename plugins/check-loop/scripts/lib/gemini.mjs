// Gemini reviewer transport: one headless `agy` run per turn.
//
// `agy` has no read-only mode (`--mode plan` still writes files), so every turn
// passes explicit deny rules, which take precedence over any allow rule. Deny
// rules for reads match exact paths only, so protected files are listed fresh
// before each turn. Reads outside the workspace cannot be confined.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { binaryAvailable, runCommand } from "./process.mjs";

const PROTECTED_NAME = /\.env|\.secret|credentials/i;
const SKIPPED_DIRS = new Set([".git", "node_modules"]);
const HOME_CREDENTIALS = [
  ".ssh", ".aws", ".gnupg", ".gemini", ".codex", ".claude", ".kube",
  ".config/gh", ".config/gcloud", ".netrc", ".npmrc",
];
const MAX_ENTRIES = 200_000;
// agy 1.6.3 cuts prompts off near 191 KB and still reports success, so a longer
// prompt would be a partial review that looks complete.
const MAX_PROMPT_BYTES = 180_000;
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const STDOUT_GRACE_MS = 2_000;
const KILL_GRACE_MS = 5_000;

function isProtectedName(name) {
  return PROTECTED_NAME.test(name) || name.toLowerCase() === "secrets";
}

/** Case-insensitive filesystems open `.ENV` as `.env`, but deny rules compare exact text. */
function caseVariants(file) {
  const dir = path.dirname(file);
  const name = path.basename(file);
  const lower = name.toLowerCase();
  const capitalized = lower.replace(/[a-z]/, (letter) => letter.toUpperCase());
  return [name, lower, name.toUpperCase(), capitalized].map((variant) => path.join(dir, variant));
}

/**
 * Absolute paths of protected files and folders under root, including symlinks to
 * or from them. agy checks rules against real paths, so linked folders are scanned
 * where they really are. A link to a parent of root is not followed: it would pull
 * in unrelated projects.
 */
export function protectedPaths(root) {
  const base = fs.realpathSync(root);
  const found = new Set();
  const protect = (file) => caseVariants(file).forEach((variant) => found.add(variant));
  const queue = [base];
  const visited = new Set(queue);
  const visit = (dir) => {
    if (visited.has(dir) || SKIPPED_DIRS.has(path.basename(dir))) return;
    visited.add(dir);
    queue.push(dir);
  };
  let entries = 0;
  while (queue.length > 0) {
    const dir = queue.pop();
    let children;
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // Unreadable to this user means unreadable to the reviewer as well.
      if (["EACCES", "EPERM", "ENOENT"].includes(error.code)) continue;
      throw error;
    }
    for (const child of children) {
      entries += 1;
      if (entries > MAX_ENTRIES) {
        throw new Error(`Too many files under ${base} to list protected paths for the Gemini reviewer.`);
      }
      const file = path.join(dir, child.name);
      const named = isProtectedName(child.name);
      if (named) protect(file);
      if (child.isSymbolicLink()) {
        let target;
        try {
          target = fs.realpathSync(file);
        } catch {
          continue;
        }
        const inside = path.relative(base, target);
        const parts = inside.startsWith("..") ? [path.basename(target)] : inside.split(path.sep);
        if (named || parts.some(isProtectedName)) {
          found.add(file);
          protect(target);
        } else if (!`${base}${path.sep}`.startsWith(target.endsWith(path.sep) ? target : `${target}${path.sep}`)
          && fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) {
          visit(target);
        }
      } else if (child.isDirectory() && !named) {
        visit(file);
      }
    }
  }
  return [...found];
}

export function buildGeminiSettings({ root, kind, home = os.homedir() }) {
  const web = kind === "research";
  const reads = [...HOME_CREDENTIALS.map((name) => path.join(home, name)), ...protectedPaths(root)];
  return {
    permissions: {
      allow: ["read_file(*)", ...(web ? ["read_url(*)"] : [])],
      deny: [
        "write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)",
        ...(web ? [] : ["read_url(*)"]),
        ...reads.map((file) => `read_file(${file})`),
      ],
    },
  };
}

function signalGroup(child, signal) {
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

/**
 * Run agy to completion. Settles on process exit even if a descendant keeps stdout
 * open. agy leads its own process group, so an interrupted parent must stop it and
 * run `cleanup` before dying from the same signal.
 */
function runAgy(args, { cwd, env, input, timeoutMs, cleanup }) {
  return new Promise((resolve) => {
    const child = spawn("agy", args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    const out = [];
    const err = [];
    let timedOut = false;
    let settled = false;
    let timer;
    let killTimer;
    const interrupt = (signal) => {
      signalGroup(child, "SIGKILL");
      cleanup();
      release();
      process.kill(process.pid, signal);
    };
    const release = () => STOP_SIGNALS.forEach((signal) => process.removeListener(signal, interrupt));
    STOP_SIGNALS.forEach((signal) => process.on(signal, interrupt));
    const settle = (code, error = null) => {
      if (settled) return;
      settled = true;
      release();
      // Descendants may have ignored SIGTERM after agy itself exited.
      if (timedOut) signalGroup(child, "SIGKILL");
      clearTimeout(timer);
      clearTimeout(killTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, error, timedOut, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8").trim() });
    };
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => settle(null, error));
    child.on("close", (code) => settle(code));
    child.on("exit", (code) => setTimeout(() => settle(code), STDOUT_GRACE_MS).unref());
    child.stdin.on("error", () => {}); // An early exit is reported through its exit code.
    child.stdin.end(input);
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        signalGroup(child, "SIGTERM");
        killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), KILL_GRACE_MS);
      }, timeoutMs);
    }
  });
}

function readEnvelope(run, options) {
  if (run.timedOut) throw new Error(`Gemini reviewer turn timed out after ${Math.round(options.timeoutMs / 6000) / 10} minute(s) and was stopped.`);
  if (run.error?.code === "ENOENT") throw new Error("The Antigravity CLI (agy) was not found. Install it and sign in with `agy login`, or turn Gemini off.");
  if (run.error) throw run.error;
  let envelope = null;
  try {
    envelope = JSON.parse(run.stdout);
  } catch {
    // Reported below unless the exit code already explains the failure.
  }
  if (run.code !== 0) throw new Error(envelope?.error || run.stderr || `agy exited with code ${run.code}.`);
  if (envelope === null || typeof envelope !== "object") throw new Error("Gemini returned malformed JSON.");
  if (envelope.status !== "SUCCESS") throw new Error(envelope.error || `Gemini finished with status ${envelope.status}.`);
  if (!envelope.conversation_id) throw new Error("Gemini returned no conversation ID.");
  if (options.resumeThreadId && envelope.conversation_id !== options.resumeThreadId) {
    throw new Error("Gemini did not resume the requested conversation.");
  }
  if (envelope.structured_output === null || typeof envelope.structured_output !== "object") {
    throw new Error("Gemini returned no structured review output.");
  }
  return envelope;
}

/**
 * One read-only reviewer turn, in the result shape the Codex transport uses.
 * agy does not report which model ran, so `model` stays null.
 */
export async function runGeminiTurn(root, options) {
  const env = options.env ?? process.env;
  const base = { model: null, effort: null, requestedModel: options.model };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-loop-agy-"));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    const bytes = Buffer.byteLength(options.prompt, "utf8");
    if (bytes > MAX_PROMPT_BYTES) {
      throw new Error(`The review is ${bytes} bytes, over the ${MAX_PROMPT_BYTES}-byte limit for Gemini. Review a smaller change, or continue without Gemini using --drop-gemini.`);
    }
    const write = (name, value) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
      return file;
    };
    const args = [
      "--no-server", "--sandbox", "--disable-slash-commands",
      "--model", options.model,
      "--output-format", "json",
      "--json-schema", write("schema.json", options.outputSchema),
      "--settings", write("settings.json", buildGeminiSettings({ root, kind: options.kind, home: env.HOME || os.homedir() })),
      ...(options.resumeThreadId ? ["--conversation", options.resumeThreadId] : []),
    ];
    options.onProgress?.(options.resumeThreadId ? `Resuming conversation ${options.resumeThreadId}.` : "Starting Gemini review.");
    const envelope = readEnvelope(await runAgy(args, { cwd: root, env, input: options.prompt, timeoutMs: options.timeoutMs ?? 0, cleanup }), options);
    options.onProgress?.("Gemini review finished.");
    return { status: 0, error: null, threadId: envelope.conversation_id, ...base, response: JSON.stringify(envelope.structured_output) };
  } catch (error) {
    return { status: 1, error: `${error.message} This is an incomplete review, not approval.`, threadId: options.resumeThreadId ?? null, ...base, response: "" };
  } finally {
    cleanup();
  }
}

/** Installation and model listing only; neither proves the account can use the model. */
export function getGeminiAvailability({ model, env = process.env }) {
  const { available, detail } = binaryAvailable("agy", ["--version"], { env });
  if (!available) return { available, version: null, modelListed: false, detail };
  const listing = runCommand("agy", ["models"], { env });
  const modelListed = listing.status === 0 && listing.stdout.split("\n").some((line) => line.split(/\s/)[0] === model);
  return { available, version: detail, modelListed, detail };
}
