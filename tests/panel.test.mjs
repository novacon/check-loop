import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadRun, renderReport, resolveRunFile, runReviewRound } from "../plugins/check-loop/scripts/lib/review-loop.mjs";

const PLAN = "# Plan\n\n1. Add the cache.\n2. Ship it.\n";
const APPROVE = { verdict: "approve" };

function finding(overrides = {}) {
  return {
    severity: "important", evidence_status: "VERIFIED", title: "Cache never invalidates", location: "plan.md:3",
    claim: "No invalidation.", evidence: "codex-evidence", impact: "Stale reads.", failure_condition: "Any write.",
    recommended_correction: "Invalidate.", origin: "new", reraise_of: null, ...overrides,
  };
}
const fixed = (id, status = "ADDRESSED") => ({ id, status, evidence: "checked" });
const accept = (...ids) => ({ decisions: ids.map((id) => ({ id, decision: "ACCEPT", reason: `private-reason-${id}` })) });

function panel(t, { geminiModel = "gemini-4-neon-high" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "check-loop-panel-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: join(root, "claude") };
  const artifact = join(root, "plan.md");
  writeFileSync(artifact, PLAN);
  // Saved responses are reused only while the repository is unchanged.
  writeFileSync(join(root, ".gitignore"), "claude\n");
  writeFileSync(join(root, "code.js"), "v1\n");
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init"]]) {
    assert.equal(spawnSync("git", args, { cwd: root }).status, 0);
  }
  const calls = { codex: [], gemini: [] };
  const queue = { codex: [], gemini: [] };
  const fake = (name, meta) => async (prompt, turn) => {
    calls[name].push({ prompt, turn });
    const next = queue[name].shift();
    assert.notEqual(next, undefined, `unexpected ${name} call`);
    if (typeof next === "function") return next();
    const response = typeof next === "string" ? next : JSON.stringify({ verdict: "changes", prior: [], findings: [], questions: [], ...next });
    return { status: 0, error: null, threadId: `${name}-thread`, response, ...meta };
  };
  const codex = fake("codex", { model: "reviewer-x", effort: "high" });
  const gemini = fake("gemini", { model: null, effort: null, requestedModel: "gemini-4-neon-high" });
  const round = (extra = {}) => runReviewRound({
    cwd: root, artifact: "plan.md", kind: "plan", requestText: "Make reads faster.",
    settings: { model: null, effort: null, maxRounds: 6, geminiModel }, env, transport: codex, geminiTransport: gemini, ...extra,
  });
  const answer = (forCodex, forGemini) => {
    if (forCodex !== undefined) queue.codex.push(forCodex);
    if (forGemini !== undefined) queue.gemini.push(forGemini);
  };
  const edit = (text = `${PLAN}\nEdit ${Math.random()}\n`) => writeFileSync(artifact, text);
  return { root, env, artifact, calls, round, answer, edit, run: () => loadRun(artifact, env) };
}

test("round 1 prompts are identical and run in parallel", { timeout: 5000 }, async (t) => {
  const p = panel(t);
  let release;
  const geminiStarted = new Promise((resolve) => { release = resolve; });
  const ok = (threadId) => ({ status: 0, error: null, threadId, response: JSON.stringify({ verdict: "approve", prior: [], findings: [], questions: [] }) });
  p.answer(async () => { await geminiStarted; return ok("c"); }, async () => { release(); return ok("g"); });
  const result = await p.round();
  assert.equal(result.outcome, "CONVERGED");
  assert.equal(p.calls.codex[0].prompt, p.calls.gemini[0].prompt);
  assert.doesNotMatch(p.calls.codex[0].prompt, /Act as Codex/);
  assert.equal(p.calls.gemini[0].turn.model, "gemini-4-neon-high");
  assert.equal(p.calls.gemini[0].turn.kind, "plan");
  assert.equal(result.reviewers.gemini.requestedModel, "gemini-4-neon-high");
});

test("the same finding from both reviewers becomes one blocker", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, { findings: [finding({ evidence: "gemini-evidence" }), finding({ title: "No rollback" })] });
  const { blockers } = await p.round();
  assert.deepEqual(blockers.map((b) => [b.id, b.raisedBy]), [["F1", ["codex", "gemini"]], ["F2", ["gemini"]]]);
  assert.equal(blockers[0].evidence, "codex-evidence");
});

test("a blocking duplicate promotes a note and brings its own evidence", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding({ evidence_status: "INFERENCE" })] }, { findings: [finding({ evidence: "gemini-evidence" })] });
  const { blockers, notes } = await p.round();
  assert.equal(blockers.length, 1);
  assert.equal(blockers[0].evidence, "gemini-evidence");
  assert.equal(blockers[0].evidenceStatus, "VERIFIED");
  assert.deepEqual(blockers[0].raisedBy, ["codex", "gemini"]);
  assert.deepEqual(notes, []);
});

test("both reviewers must confirm a shared finding", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, { findings: [finding()] });
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F1")] }, { prior: [fixed("F1", "NOT_ADDRESSED")] });
  const second = await p.round({ adjudication: accept("F1") });
  assert.deepEqual(second.blockers.map((b) => b.id), ["F1"]);
  p.edit();
  p.answer({ prior: [] }, { prior: [fixed("F1")] });
  const third = await p.round({ adjudication: accept("F1") });
  assert.equal(third.outcome, "CONVERGED — 1 FIX(ES) UNCONFIRMED", "an earlier confirmation must not cover a new fix");
});

test("a shared finding converges once both confirm it", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, { findings: [finding()] });
  await p.round();
  p.edit();
  p.answer({ ...APPROVE, prior: [fixed("F1")] }, { ...APPROVE, prior: [fixed("F1")] });
  const second = await p.round({ adjudication: accept("F1") });
  assert.equal(second.outcome, "CONVERGED");
  assert.match(renderReport(p.run(), p.env), /\| Reviewer \| Round \| Blockers \| Notes \| Fixes confirmed \|[\s\S]*\| Gemini \| 2 \| 0 \| 0 \| 1 \|/);
});

test("a reviewer cannot confirm or dispute the other reviewer's finding", async (t) => {
  const p = panel(t);
  p.answer(APPROVE, { findings: [finding(), finding({ title: "No rollback" })] });
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F1"), fixed("F2", "REJECTION_DISPUTED")] }, {});
  const second = await p.round({ adjudication: { decisions: [
    { id: "F1", decision: "ACCEPT", reason: "r" }, { id: "F2", decision: "REJECT", reason: "r" },
  ] } });
  assert.deepEqual(second.unconfirmed, ["F1"]);
  assert.deepEqual(second.blockers, []);
});

test("closure prompts share only the title of the other reviewer's fixes", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, { findings: [finding({ title: "No rollback" })] });
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F1")] }, { prior: [fixed("F2")] });
  await p.round({ adjudication: accept("F1", "F2") });
  const { prompt, turn } = p.calls.gemini[1];
  assert.equal(turn.threadId, "gemini-thread");
  assert.equal(p.calls.codex[1].turn.threadId, "codex-thread");
  assert.match(prompt, /Fixes made for another reviewer \(context only\):\n- F1 Cache never invalidates\n/);
  assert.match(prompt, /private-reason-F2/);
  assert.doesNotMatch(prompt, /codex-evidence|private-reason-F1/);
});

for (const [label, failure] of [
  ["a failed turn", () => ({ status: 1, error: "quota exhausted" })],
  ["malformed output", "not json"],
  ["a thrown error", () => { throw new Error("spawn failed"); }],
]) {
  test(`${label} from Gemini is not approval, and the retry reruns only Gemini`, async (t) => {
    const p = panel(t);
    p.answer({ findings: [finding()] }, failure);
    const failed = await p.round();
    assert.equal(failed.status, 1);
    assert.equal(failed.next, "retry");
    assert.match(failed.error, /gemini/i);
    assert.equal(p.run(), null);
    const sidecar = resolveRunFile(p.artifact, p.env).replace(/\.json$/, ".partial.json");
    assert.ok(existsSync(sidecar));

    p.answer(undefined, APPROVE);
    const retried = await p.round();
    assert.deepEqual(retried.blockers.map((b) => b.id), ["F1"]);
    assert.match(retried.summary, /reused the saved Codex review/i);
    assert.equal(p.calls.codex.length, 1);
    assert.equal(p.calls.gemini.length, 2);
    assert.equal(p.run().reviewers.codex.threadId, "codex-thread");
    assert.equal(existsSync(sidecar), false);
  });
}

test("a failed closure round keeps the pending decision open for the same retry", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, APPROVE);
  await p.round();
  p.edit();
  p.answer(() => ({ status: 1, error: "disconnected" }), APPROVE);
  assert.match((await p.round({ adjudication: accept("F1") })).error, /codex/i);
  assert.deepEqual(p.run().pending, ["F1"]);
  p.answer({ prior: [fixed("F1")] });
  assert.equal((await p.round({ adjudication: accept("F1") })).outcome, "CONVERGED");
  assert.equal(p.calls.gemini.length, 2);
});

test("a changed plan discards the saved response", async (t) => {
  const p = panel(t);
  p.answer(APPROVE, () => ({ status: 1, error: "quota" }));
  await p.round();
  p.edit();
  p.answer(APPROVE, APPROVE);
  await p.round();
  assert.equal(p.calls.codex.length, 2);
});

test("dropping Gemini is explicit, labeled, and lasts", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, { findings: [finding(), finding({ title: "No rollback" })] });
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F1"), fixed("F2")] });
  const done = await p.round({ adjudication: accept("F1", "F2"), dropGemini: true });
  assert.equal(done.outcome, "CONVERGED — 1 FIX(ES) UNCONFIRMED — GEMINI DROPPED");
  assert.deepEqual(done.unconfirmed, ["F2"]);
  assert.equal(p.calls.gemini.length, 1);
  assert.match(renderReport(p.run(), p.env), /GEMINI DROPPED/);
});

test("a first round can proceed without a failing Gemini once dropped", async (t) => {
  const p = panel(t);
  p.answer(APPROVE, () => ({ status: 1, error: "quota" }));
  await p.round();
  const done = await p.round({ dropGemini: true });
  assert.equal(done.outcome, "CONVERGED — GEMINI DROPPED");
  assert.equal(p.calls.codex.length, 1, "the saved Codex review is reused");
});

test("dropping Gemini when it is off, or omitting its transport when on, is refused", async (t) => {
  await assert.rejects(panel(t, { geminiModel: null }).round({ dropGemini: true }), /not part of this review/);
  await assert.rejects(panel(t).round({ geminiTransport: undefined }), /Gemini/);
});

test("a run saved by an older version continues with Codex only", async (t) => {
  const p = panel(t, { geminiModel: null });
  p.answer({ findings: [finding()] });
  await p.round();
  const file = resolveRunFile(p.artifact, p.env);
  const old = JSON.parse(readFileSync(file, "utf8"));
  old.reviewer = { threadId: "thread-1", model: "reviewer-x", effort: "high" };
  delete old.reviewers;
  delete old.settings.geminiModel;
  for (const item of old.findings) { delete item.raisedBy; delete item.confirmedBy; }
  for (const entry of old.history) delete entry.reviewers;
  writeFileSync(file, JSON.stringify(old));

  p.edit();
  p.answer({ prior: [fixed("F1")] });
  const done = await p.round({ adjudication: accept("F1") });
  assert.equal(done.outcome, "CONVERGED");
  assert.equal(p.calls.codex[1].turn.threadId, "thread-1");
  assert.equal(p.calls.gemini.length, 0);
  assert.doesNotMatch(renderReport(p.run(), p.env), /\| Reviewer \|/);
});

// One reviewer's ledger entries must never hide, reopen, or stall on the other's.
test("a finding is not discarded because it names or resembles the other reviewer's", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, { findings: [finding({ title: "Token leak", location: "plan.md:4", evidence_status: "INFERENCE" })] });
  await p.round();
  p.edit();
  p.answer(
    { prior: [fixed("F1", "NOT_ADDRESSED")], findings: [finding({ title: "Token leak", location: "plan.md:4", severity: "critical", origin: "missed" })] },
    { findings: [finding({ title: "Fix drops writes", severity: "critical", origin: "regression", reraise_of: "F1" })] },
  );
  const second = await p.round({ adjudication: accept("F1") });
  assert.deepEqual(second.blockers.map((b) => [b.title, b.raisedBy]).sort(), [
    ["Cache never invalidates", ["codex"]], ["Fix drops writes", ["gemini"]], ["Token leak", ["codex"]],
  ]);
  assert.doesNotMatch(second.summary, /suppressed/);
});

test("the other reviewer cannot reopen a rejection or spend its dispute", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding(), finding({ title: "No rollback" })] }, APPROVE);
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F2")] }, { findings: [finding({ severity: "minor", evidence_status: "INFERENCE", origin: "regression" })] });
  await p.round({ adjudication: { decisions: [{ id: "F1", decision: "REJECT", reason: "r" }, { id: "F2", decision: "ACCEPT", reason: "r" }] } });
  const rejected = p.run().findings.find((item) => item.id === "F1");
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.disputes, 0);
});

test("a disagreement over a fix gets a normal retry instead of an early stall", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, APPROVE);
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F1")] }, { findings: [finding({ origin: "regression" })] });
  const second = await p.round({ adjudication: accept("F1") });
  assert.equal(second.next, "adjudicate");
  assert.deepEqual(second.blockers.map((b) => b.raisedBy), [["gemini"]]);
});

test("a risk the user waived stays settled for both reviewers", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding(), finding({ title: "No rollback" })] }, APPROVE);
  await p.round();
  p.edit();
  p.answer({ prior: [fixed("F2")] }, { findings: [finding({ origin: "regression" })] });
  const second = await p.round({ adjudication: { decisions: [{ id: "F1", decision: "WAIVE", reason: "user accepted" }, { id: "F2", decision: "ACCEPT", reason: "r" }] } });
  assert.equal(second.outcome, "CONVERGED");
});

test("both reviewers' evidence reaches the orchestrator on a shared finding", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding(), finding({ title: "No rollback" })] }, { findings: [finding(), finding({ title: "No rollback" })] });
  await p.round();
  p.edit();
  const say = (who) => ({ prior: [
    { id: "F1", status: "REJECTION_DISPUTED", evidence: `${who} dispute` }, { id: "F2", status: "NOT_ADDRESSED", evidence: `${who} objection` },
  ] });
  p.answer(say("codex"), say("gemini"));
  const second = await p.round({ adjudication: { decisions: [{ id: "F1", decision: "REJECT", reason: "r" }, { id: "F2", decision: "ACCEPT", reason: "r" }] } });
  const note = (id) => second.blockers.find((b) => b.id === id).reviewerNote;
  assert.equal(note("F1"), "Codex: codex dispute\nGemini: gemini dispute");
  assert.equal(note("F2"), "Codex: codex objection\nGemini: gemini objection");
  assert.equal(second.blockers.length, 2);
  assert.equal(p.run().findings[0].disputes, 1);
});

test("a saved response is not reused after the code or the reviewer effort changes", async (t) => {
  for (const change of [
    (p) => { writeFileSync(join(p.root, "code.js"), "v2\n"); return {}; },
    (p) => { writeFileSync(join(p.root, "new.js"), "x\n"); return {}; },
    () => ({ settings: { model: null, effort: "high", maxRounds: 6, geminiModel: "gemini-4-neon-high" } }),
  ]) {
    const p = panel(t);
    p.answer(APPROVE, () => ({ status: 1, error: "quota" }));
    await p.round();
    const extra = change(p);
    p.answer(APPROVE, APPROVE);
    assert.doesNotMatch((await p.round(extra)).summary, /reused/);
    assert.equal(p.calls.codex.length, 2);
  }
});

test("a finished review is saved while the other reviewer is still running", async (t) => {
  const p = panel(t);
  const sidecar = resolveRunFile(p.artifact, p.env).replace(/\.json$/, ".partial.json");
  let savedInTime = false;
  p.answer(APPROVE, async () => {
    for (let i = 0; i < 100 && !savedInTime; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      savedInTime = existsSync(sidecar);
    }
    return { status: 1, error: "quota" };
  });
  await p.round();
  assert.ok(savedInTime);
});

test("a dropped Gemini stays dropped when the same round then fails", async (t) => {
  const p = panel(t);
  p.answer({ findings: [finding()] }, APPROVE);
  await p.round();
  p.edit();
  p.answer(() => ({ status: 1, error: "disconnected" }));
  await p.round({ adjudication: accept("F1"), dropGemini: true });
  assert.deepEqual(p.run().pending, ["F1"]);
  p.answer({ prior: [fixed("F1")] });
  assert.equal((await p.round({ adjudication: accept("F1") })).outcome, "CONVERGED — GEMINI DROPPED");
  assert.equal(p.calls.gemini.length, 1);
});

test("every prompt tells reviewers to stay out of protected files", async (t) => {
  for (const kind of ["plan", "research"]) {
    const p = panel(t);
    p.answer({ findings: [finding()] }, APPROVE);
    const [first] = (await p.round({ kind })).blockers;
    p.edit();
    p.answer({ prior: [fixed(first.id)] }, APPROVE);
    await p.round({ kind, adjudication: accept(first.id) });
    for (const { prompt } of [...p.calls.codex, ...p.calls.gemini]) assert.match(prompt, /Do not open files matching \*\.env\*/);
  }
});
