import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { buildGeminiSettings, getGeminiAvailability, protectedPaths, runGeminiTurn } from "../plugins/check-loop/scripts/lib/gemini.mjs";

const OK = { conversation_id: "c1", status: "SUCCESS", response: "x", structured_output: { verdict: "approve" } };

// A stand-in `agy` that records what it was given, then prints a canned envelope.
function harness(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "check-loop-gemini-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "repo");
  const bin = join(base, "bin");
  const home = join(base, "home");
  for (const dir of [root, bin, home]) mkdirSync(dir);
  const log = join(base, "log.json");
  const plan = join(base, "plan.json");
  writeFileSync(join(bin, "agy"), `#!${process.execPath}
const fs = require("node:fs");
const plan = JSON.parse(fs.readFileSync(${JSON.stringify(plan)}, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.6.3"); process.exit(0); }
if (args[0] === "models") { console.log("gemini-4-neon-high\\tGemini Neon (High)"); process.exit(0); }
const value = (flag) => args[args.indexOf(flag) + 1];
const settingsFile = value("--settings");
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  args, pid: process.pid, cwd: process.cwd(), stdin: fs.readFileSync(0, "utf8"), settingsFile,
  settings: JSON.parse(fs.readFileSync(settingsFile, "utf8")),
  schema: JSON.parse(fs.readFileSync(value("--json-schema"), "utf8")),
}));
if (plan.stubbornChild) {
  const child = require("node:child_process").spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 20000); console.log('up')"], { stdio: ["ignore", "pipe", "ignore"] });
  child.stdout.once("data", () => fs.writeFileSync(plan.stubbornChild, String(child.pid)));
}
if (plan.hang) setInterval(() => {}, 1000);
else {
  if (plan.holdStdout) require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 8000)"], { stdio: ["ignore", "inherit", "ignore"], detached: true }).unref();
  if (plan.stderr) process.stderr.write(plan.stderr);
  process.stdout.write(plan.raw ?? JSON.stringify(plan.envelope), () => process.exit(plan.exit ?? 0));
}
`);
  chmodSync(join(bin, "agy"), 0o755);
  const env = { PATH: bin, HOME: home };
  const run = (behavior = {}, options = {}) => {
    writeFileSync(plan, JSON.stringify({ envelope: OK, ...behavior }));
    return runGeminiTurn(root, { prompt: "/review this", model: "neon", outputSchema: { type: "object" }, kind: "plan", timeoutMs: 20_000, env, ...options });
  };
  const seen = () => JSON.parse(readFileSync(log, "utf8"));
  return { base, root, home, env, run, seen };
}

test("the prompt goes to stdin and every turn carries read-only deny rules", async (t) => {
  const h = harness(t);
  const result = await h.run();
  assert.deepEqual(result, {
    status: 0, error: null, threadId: "c1", model: null, effort: null, requestedModel: "neon", response: '{"verdict":"approve"}',
  });
  const { args, stdin, settings, schema, cwd, settingsFile } = h.seen();
  assert.equal(stdin, "/review this");
  assert.equal(cwd, h.root);
  assert.deepEqual(schema, { type: "object" });
  for (const flag of ["--no-server", "--sandbox", "--disable-slash-commands"]) assert.ok(args.includes(flag), flag);
  for (const flag of ["--print", "-p", "--mode", "--dangerously-skip-permissions", "--conversation"]) assert.ok(!args.includes(flag), flag);
  for (const rule of ["write_file(*)", "command(*)", "mcp(*)", "execute_url(*)", "download_url(*)", "read_url(*)", `read_file(${join(h.home, ".ssh")})`]) {
    assert.ok(settings.permissions.deny.includes(rule), rule);
  }
  assert.equal(existsSync(dirname(settingsFile)), false, "temporary files are removed");

  await h.run({}, { resumeThreadId: "c1" });
  const resumed = h.seen();
  assert.equal(resumed.args[resumed.args.indexOf("--conversation") + 1], "c1");
  assert.ok(resumed.settings.permissions.deny.includes("write_file(*)"));
});

test("read_url is allowed only for research", (t) => {
  const h = harness(t);
  for (const kind of ["plan", "step", "research"]) {
    const { allow, deny } = buildGeminiSettings({ root: h.root, kind, home: h.home }).permissions;
    assert.equal(allow.includes("read_url(*)"), kind === "research", kind);
    assert.equal(deny.includes("read_url(*)"), kind !== "research", kind);
  }
});

test("protected files are listed again on every turn", async (t) => {
  const h = harness(t);
  await h.run();
  const rule = `read_file(${join(h.root, "sub/.env.local")})`;
  assert.ok(!h.seen().settings.permissions.deny.includes(rule));
  mkdirSync(join(h.root, "sub"));
  writeFileSync(join(h.root, "sub/.env.local"), "V=1");
  await h.run();
  assert.ok(h.seen().settings.permissions.deny.includes(rule));
});

test("protected names, folders, symlinks, and case variants are covered", (t) => {
  const h = harness(t);
  const at = (...parts) => join(h.root, ...parts);
  mkdirSync(at("secrets"));
  mkdirSync(at("node_modules/x"), { recursive: true });
  for (const file of [".env", "prod.env", "app.secret.json", "AWS_Credentials", "ok.js", "secrets/a.txt", "node_modules/x/.env"]) writeFileSync(at(file), "v");
  symlinkSync(at(".env"), at("notes.txt"));
  const outside = join(h.base, "outside.txt");
  writeFileSync(outside, "v");
  mkdirSync(at("linked"));
  symlinkSync(outside, at("linked/.env"));
  symlinkSync(join(h.base, "missing"), at("dangling"));
  const paths = protectedPaths(h.root);
  for (const path of [at(".env"), at(".ENV"), at("prod.env"), at("app.secret.json"), at("AWS_Credentials"), at("secrets"), at("notes.txt"), at("linked/.env"), outside]) {
    assert.ok(paths.includes(path), path);
  }
  assert.ok(!paths.includes(at("ok.js")));
  assert.ok(!paths.some((path) => path.includes("node_modules")));
});

test("anything short of a complete structured answer is an incomplete review", async (t) => {
  const h = harness(t);
  const cases = [
    [{ exit: 1, stderr: "quota exhausted" }, {}, /quota exhausted/],
    [{ envelope: { ...OK, status: "ERROR", error: "model overloaded" } }, {}, /model overloaded/],
    [{ envelope: { ...OK, status: "WAITING" } }, {}, /WAITING/],
    [{ envelope: { ...OK, structured_output: undefined } }, {}, /structured/],
    [{ raw: "not json" }, {}, /JSON/],
    [{ envelope: { ...OK, conversation_id: "other" } }, { resumeThreadId: "c1" }, /conversation/],
    [{ envelope: { ...OK, conversation_id: "" } }, {}, /conversation/],
  ];
  for (const [behavior, options, error] of cases) {
    const result = await h.run(behavior, options);
    assert.equal(result.status, 1, JSON.stringify(behavior));
    assert.match(result.error, error);
    assert.equal(result.response, "");
  }
});

test("a child holding stdout open cannot hang the review", async (t) => {
  const h = harness(t);
  const start = Date.now();
  assert.equal((await h.run({ holdStdout: true })).status, 0);
  assert.ok(Date.now() - start < 5000);
});

test("a timed-out reviewer is stopped", async (t) => {
  const h = harness(t);
  const result = await h.run({ hang: true }, { timeoutMs: 700 });
  assert.equal(result.status, 1);
  assert.match(result.error, /timed out/);
  assert.throws(() => process.kill(h.seen().pid, 0), /ESRCH/);
});

test("a missing agy names the fix, and availability reports the model listing", async (t) => {
  const h = harness(t);
  assert.match((await h.run({}, { env: { ...h.env, PATH: h.home } })).error, /agy.*not found/i);
  assert.deepEqual(getGeminiAvailability({ model: "gemini-4-neon-high", env: h.env }), { available: true, version: "1.6.3", modelListed: true, detail: "1.6.3" });
  assert.equal(getGeminiAvailability({ model: "nope", env: h.env }).modelListed, false);
  assert.equal(getGeminiAvailability({ model: "nope", env: { ...h.env, PATH: h.home } }).available, false);
});

test("a prompt agy would silently truncate is refused before it is sent", async (t) => {
  const h = harness(t);
  const fits = "é".repeat(90_000);
  assert.equal((await h.run({}, { prompt: fits })).status, 0);
  const result = await h.run({}, { prompt: `${fits}x` });
  assert.equal(result.status, 1);
  assert.match(result.error, /180001 bytes.*--drop-gemini/s);
  assert.equal(h.seen().stdin, fits, "agy must not run for the oversized prompt");
});

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const waitFor = async (check, ms = 5000) => {
  for (let waited = 0; waited < ms; waited += 25) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
};

test("a timeout also stops a child that ignores the polite signal", async (t) => {
  const h = harness(t);
  const pidFile = join(h.base, "child.pid");
  const result = await h.run({ hang: true, stubbornChild: pidFile }, { timeoutMs: 1500 });
  assert.match(result.error, /timed out/);
  const pid = Number(readFileSync(pidFile, "utf8"));
  assert.ok(await waitFor(() => !alive(pid)), "child still running");
});

test("interrupting the review stops agy and removes its temporary files", async (t) => {
  const h = harness(t);
  const tmp = join(h.base, "tmp");
  mkdirSync(tmp);
  writeFileSync(join(h.base, "plan.json"), JSON.stringify({ hang: true }));
  const module = new URL("../plugins/check-loop/scripts/lib/gemini.mjs", import.meta.url).href;
  const script = `import { runGeminiTurn } from ${JSON.stringify(module)};
await runGeminiTurn(${JSON.stringify(h.root)}, { prompt: "p", model: "neon", outputSchema: {}, kind: "plan", timeoutMs: 60000 });`;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", script], { env: { ...h.env, TMPDIR: tmp }, stdio: "ignore" });
  const exited = new Promise((resolve) => parent.on("exit", (code, signal) => resolve(signal)));
  const log = join(h.base, "log.json");
  assert.ok(await waitFor(() => { try { return h.seen().pid > 0; } catch { return false; } }), log);
  const { pid, settingsFile } = h.seen();
  parent.kill("SIGTERM");
  assert.equal(await exited, "SIGTERM");
  assert.ok(await waitFor(() => !alive(pid)), "agy still running");
  assert.equal(existsSync(dirname(settingsFile)), false);
});

test("folders linked into the workspace are scanned at their real location", (t) => {
  const h = harness(t);
  const other = join(h.base, "other");
  mkdirSync(join(other, "deep"), { recursive: true });
  writeFileSync(join(other, "deep/.env"), "v");
  symlinkSync(other, join(h.root, "shared"));
  symlinkSync(h.root, join(other, "loop"));
  symlinkSync(h.base, join(h.root, "up"));
  writeFileSync(join(h.base, "sibling.env"), "v");
  const paths = protectedPaths(h.root);
  assert.ok(paths.includes(join(other, "deep/.env")));
  assert.ok(!paths.includes(join(h.base, "sibling.env")), "a link to a parent folder must not pull in unrelated projects");
});
