import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyTurnNotification,
  assertEffectiveThreadSettings,
  buildResultStatus,
} from "../plugins/check-loop/scripts/lib/codex.mjs";
import { buildReviewResult } from "../plugins/check-loop/scripts/lib/review-result.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(ROOT, "plugins/check-loop/scripts/codex-invoke.mjs");

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "check-loop-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const configDir = join(root, "claude");
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  mkdirSync(join(configDir, "check-loop"), { recursive: true });
  const userFile = join(configDir, "check-loop/config.json");
  const projectFile = join(cwd, ".claude/check-loop.json");
  const write = (file, value) => writeFileSync(file, JSON.stringify(value));
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDir };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
  const config = (...args) => {
    const result = run("config", ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, cwd, env, userFile, projectFile, write, run, config };
}

test("reviewer settings merge per key and command overrides can reset to Codex defaults", (t) => {
  const w = workspace(t);
  w.write(w.userFile, { model: "reviewer-user", effort: "high", maxRounds: 9 });
  w.write(w.projectFile, { model: "reviewer-project" });
  assert.deepEqual(w.config(), { model: "reviewer-project", effort: "high", maxRounds: 9, implementerModel: null, geminiModel: null });

  assert.deepEqual(w.config("--project", "--model", "reviewer-selected", "--effort", "medium"), {
    model: "reviewer-selected", effort: "medium", maxRounds: 9, implementerModel: null, geminiModel: null,
  });
  assert.deepEqual(JSON.parse(readFileSync(w.userFile, "utf8")), {
    model: "reviewer-user", effort: "high", maxRounds: 9,
  });

  assert.deepEqual(w.config("--project", "--model", "default", "--effort", "default"), {
    model: null, effort: null, maxRounds: 9, implementerModel: null, geminiModel: null,
  });
  assert.deepEqual(w.config(), { model: null, effort: null, maxRounds: 9, implementerModel: null, geminiModel: null });
});

test("changing one saved setting preserves other reviewer choices", (t) => {
  const w = workspace(t);
  w.write(w.userFile, { model: "reviewer-chosen", effort: "high", maxRounds: 12 });
  assert.deepEqual(w.config("--max-rounds", "4"), {
    model: "reviewer-chosen", effort: "high", maxRounds: 4, implementerModel: null, geminiModel: null,
  });
  assert.deepEqual(w.config(), { model: "reviewer-chosen", effort: "high", maxRounds: 4, implementerModel: null, geminiModel: null });
});

test("implementer model inherits the session model by default and can be saved or reset", (t) => {
  const w = workspace(t);
  assert.equal(w.config().implementerModel, null);
  assert.equal(w.config("--implementer-model", "sonnet").implementerModel, "sonnet");
  assert.equal(JSON.parse(readFileSync(w.userFile, "utf8")).implementerModel, "sonnet");
  assert.equal(w.config("--project", "--implementer-model", "default").implementerModel, null);
  assert.equal(JSON.parse(readFileSync(w.userFile, "utf8")).implementerModel, "sonnet");
  assert.notEqual(w.run("config", "--implementer-model", "").status, 0);
});

test("--cwd resolves the target project's overrides rather than the caller's", (t) => {
  const w = workspace(t);
  w.write(w.projectFile, { model: "caller-reviewer" });
  const target = join(w.cwd, "nested project");
  mkdirSync(join(target, ".claude"), { recursive: true });
  w.write(join(target, ".claude/check-loop.json"), { model: "target-reviewer", maxRounds: 3 });
  assert.equal(w.config("--cwd", target).model, "target-reviewer");
  w.config("--cwd", target, "--project", "--effort", "low");
  assert.equal(w.config("--cwd", target).effort, "low");
  assert.deepEqual(JSON.parse(readFileSync(w.projectFile, "utf8")), { model: "caller-reviewer" });
});

test("invalid round limits and model values cannot partially overwrite settings", (t) => {
  const w = workspace(t);
  const saved = { model: "keep-reviewer", effort: "high", maxRounds: 7 };
  w.write(w.userFile, saved);
  for (const bad of ["0", "41", "2.5", "NaN", "3junk"]) {
    const result = w.run("config", "--model", "unwanted-reviewer", "--max-rounds", bad);
    assert.notEqual(result.status, 0, `accepted maxRounds=${bad}`);
    assert.match(result.stderr, /round/i);
    assert.deepEqual(JSON.parse(readFileSync(w.userFile, "utf8")), saved);
  }
  const empty = w.run("config", "--model", "");
  assert.notEqual(empty.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(w.userFile, "utf8")), saved);
});

test("malformed project config is reported rather than silently using a different reviewer", (t) => {
  const w = workspace(t);
  w.write(w.userFile, { model: "user-reviewer" });
  writeFileSync(w.projectFile, "{ broken json");
  const result = w.run("config");
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(w.projectFile), result.stderr);
});

test("unsupported settings and misspelled CLI flags fail visibly", (t) => {
  const w = workspace(t);
  for (const args of [
    ["config", "--modle", "reviewer"],
    ["setup", "--modle", "reviewer"],
    ["turn", "--prompt", "review", "--modle", "reviewer"],
    ["review", "--modle", "reviewer"],
    ["round", "--artifact", "plan.md", "--modle", "reviewer"],
    ["report", "--artifact", "plan.md", "--verbose"],
    ["turn", "--prompt", "review", "--timeout-minutes", "0"],
    ["turn", "--prompt", "a", "--prompt-file", "b"],
    ["config", "unexpected"],
    ["config", "--model"],
  ]) {
    const result = w.run(...args);
    assert.notEqual(result.status, 0, `silently accepted ${args.join(" ")}`);
    assert.match(result.stderr, /unknown|unexpected|unsupported|missing|unrecognized|invalid/i);
  }
  w.write(w.projectFile, { modle: "misspelled-reviewer" });
  const result = w.run("config");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /modle/);
});

test("both round-limit boundaries are usable", (t) => {
  const w = workspace(t);
  assert.equal(w.config("--max-rounds", "1").maxRounds, 1);
  assert.equal(w.config("--max-rounds", "40").maxRounds, 40);
});

test("a model substitution cannot turn a completed response into an approved review", () => {
  const state = { expectedModel: "chosen-reviewer", error: null, onProgress: null };
  applyTurnNotification(state, {
    method: "model/rerouted",
    params: { fromModel: "chosen-reviewer", toModel: "different-reviewer", reason: "capacity" },
  });
  assert.match(state.error.message, /Unexpected model reroute/);
  assert.equal(buildResultStatus({ error: state.error, finalTurn: { status: "completed" } }), 1);
});

test("effective model and effort mismatches fail before a review can be accepted", () => {
  assert.throws(() => assertEffectiveThreadSettings(
    { model: "other-reviewer", reasoningEffort: "high" },
    { model: "chosen-reviewer", effort: "high" },
  ), /Unexpected effective model/);
  assert.throws(() => assertEffectiveThreadSettings(
    { model: "chosen-reviewer", reasoningEffort: "low" },
    { model: "chosen-reviewer", effort: "high" },
  ), /Unexpected effective reasoning effort/);
  assert.throws(() => assertEffectiveThreadSettings(
    { model: "chosen-reviewer" },
    { model: "chosen-reviewer", effort: "high" },
  ), /Unexpected effective reasoning effort/);
});

test("missing or malformed review text is failure rather than implicit approval", () => {
  for (const response of ["", " \n\t", null, undefined, { findings: [] }]) {
    const result = buildReviewResult({ status: 0, threadId: "review-thread" }, response);
    assert.equal(result.status, 1);
    assert.match(result.error, /no review text|malformed review text/);
  }
});

test("approval text cannot mask a failed transport or server error", () => {
  const approval = "PLAN APPROVED -- No remaining concerns.";
  const failed = buildReviewResult({
    status: 1,
    error: { message: "Reviewer quota exhausted" },
    stderr: "less useful diagnostic",
  }, approval);
  assert.equal(failed.status, 1);
  assert.equal(failed.error, "Reviewer quota exhausted");
  assert.equal(failed.response, approval);

  const finalError = buildReviewResult({
    status: 0,
    turn: { error: { message: "Review interrupted" } },
  }, approval);
  assert.equal(finalError.status, 1);
  assert.equal(finalError.error, "Review interrupted");
});

test("failed runs retain actionable diagnostics even when review text is missing", () => {
  const result = buildReviewResult({ status: 1, stderr: "Authentication expired\n" }, "");
  assert.equal(result.status, 1);
  assert.equal(result.error, "Authentication expired");
});

test("Gemini is off by default, follows precedence, and can be turned off again", (t) => {
  const w = workspace(t);
  assert.equal(w.config().geminiModel, null);
  w.write(w.userFile, { model: "keep", geminiModel: "user-gemini" });
  w.write(w.projectFile, { geminiModel: "project-gemini" });
  assert.equal(w.config().geminiModel, "project-gemini");
  w.write(w.projectFile, {});
  assert.equal(w.config("--gemini-model", "gemini-4-neon-high").geminiModel, "gemini-4-neon-high");
  assert.notEqual(w.run("config", "--gemini-model", "").status, 0);
  assert.equal(w.config().geminiModel, "gemini-4-neon-high");
  const off = w.config("--gemini-model", "default");
  assert.equal(off.geminiModel, null);
  assert.equal(off.model, "keep");
  assert.match(w.run("turn", "--prompt", "x", "--gemini-model", "g").stderr, /Unknown turn option/);
});

const REVIEW = JSON.stringify({ verdict: "approve", prior: [], findings: [], questions: [] });

/** Put fake reviewer CLIs first on PATH; only git and node remain reachable besides them. */
function fakeClis(t, w, { agy = true } = {}) {
  const bin = join(w.root, "bin");
  mkdirSync(bin);
  const script = (name, body) => {
    writeFileSync(join(bin, name), `#!${process.execPath}\n${body}`);
    chmodSync(join(bin, name), 0o755);
  };
  script("codex", `
const args = process.argv.slice(2);
if (args[0] !== "app-server" || args[1] === "--help") { console.log("ok"); process.exit(0); }
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start") send({ id, result: { thread: { id: "codex-1", model: "codex-model", reasoningEffort: "high" } } });
  if (method === "turn/start") {
    send({ id, result: { turn: { id: "t1", status: "inProgress" } } });
    send({ method: "item/completed", params: { threadId: "codex-1", item: { type: "agentMessage", text: ${JSON.stringify(REVIEW)} } } });
    send({ method: "turn/completed", params: { threadId: "codex-1", turn: { id: "t1", status: "completed" } } });
  }
});`);
  if (agy) {
    script("agy", `
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.6.3"); process.exit(0); }
if (args[0] === "models") { console.log("neon\\tGemini Neon"); process.exit(0); }
require("node:fs").readFileSync(0);
console.log(JSON.stringify({ conversation_id: "g1", status: "SUCCESS", structured_output: ${REVIEW} }));`);
  }
  w.env.PATH = `${bin}:/usr/bin:/bin`;
}

test("round runs both reviewer CLIs and reports Gemini's model as requested", (t) => {
  const w = workspace(t);
  fakeClis(t, w);
  writeFileSync(join(w.cwd, "plan.md"), "# Plan\n");
  writeFileSync(join(w.cwd, "request.md"), "Do it.\n");
  const result = w.run("round", "--artifact", "plan.md", "--kind", "plan", "--request-file", "request.md", "--gemini-model", "neon");
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.outcome, "CONVERGED");
  assert.deepEqual(payload.reviewers, { codex: { model: "codex-model", effort: "high" }, gemini: { requestedModel: "neon", dropped: false } });
  assert.match(result.stderr, /\[codex\][\s\S]*\[gemini\]|\[gemini\][\s\S]*\[codex\]/);
});

test("round --drop-gemini finishes with Codex and says so", (t) => {
  const w = workspace(t);
  fakeClis(t, w, { agy: false });
  w.write(w.userFile, { geminiModel: "neon" });
  writeFileSync(join(w.cwd, "plan.md"), "# Plan\n");
  writeFileSync(join(w.cwd, "request.md"), "Do it.\n");
  const args = ["round", "--artifact", "plan.md", "--kind", "plan", "--request-file", "request.md"];
  const failed = w.run(...args);
  assert.equal(failed.status, 1);
  assert.match(JSON.parse(failed.stdout).error, /Gemini[\s\S]*agy/);
  assert.equal(JSON.parse(w.run(...args, "--drop-gemini").stdout).outcome, "CONVERGED — GEMINI DROPPED");
});

test("setup checks agy only when Gemini is on", (t) => {
  const w = workspace(t);
  fakeClis(t, w, { agy: false });
  const off = w.run("setup");
  assert.equal(off.status, 0, off.stdout);
  assert.doesNotMatch(off.stdout, /agy/);
  w.write(w.userFile, { geminiModel: "neon" });
  const missing = w.run("setup");
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /agy CLI: NOT FOUND/);
});

test("setup flags a Gemini model that agy does not list", (t) => {
  const w = workspace(t);
  fakeClis(t, w);
  assert.equal(w.run("setup", "--gemini-model", "neon").status, 0);
  const unlisted = w.run("setup", "--gemini-model", "typo");
  assert.equal(unlisted.status, 1);
  assert.match(unlisted.stdout, /typo.*NOT LISTED/);
});

test("step --begin refuses --drop-gemini instead of ignoring it", (t) => {
  const w = workspace(t);
  const result = w.run("step", "--plan", "plan.md", "--step", "1", "--begin", "--drop-gemini");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--drop-gemini/);
});
