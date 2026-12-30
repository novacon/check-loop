# Gemini Reviewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Gemini as an optional second reviewer that runs in parallel with Codex on plan, research, and execute reviews.

**Architecture:** A new `lib/gemini.mjs` runs the `agy` CLI read-only and returns the same result shape as the Codex transport. `runReviewRound` calls one or two transports, merges their findings into the existing ledger, and records who raised and who confirmed each finding. The CLI passes the Gemini transport only when `geminiModel` is set.

**Tech Stack:** Node.js ES modules, `node --test`, `agy` 1.6.3 or later. No npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-30-gemini-reviewer-design.md`

## Global Constraints

- `geminiModel` defaults to `null` (off). With it off, existing tests pass and Codex behavior is unchanged.
- Every reviewer path is read-only. A failed, missing, or malformed review is never approval.
- Reviewer agreement is not evidence and never changes severity or blocking.
- Report Gemini's model as `requestedModel`, never as confirmed.
- Do not touch `site/index.html`; it has uncommitted user edits.
- Do not commit or push without the user's explicit approval. Tasks therefore end with a passing test run, not a commit.
- Target version `5.4.0` in all four version locations.

## Review Focus

1. A protected file created between rounds must be denied on the next turn (Task 2).
2. A symlink to a protected file must not expose it (Task 2, live check in Task 5).
3. `agy` exits but a child keeps stdout open: the turn must still finish (Task 2).
4. Codex succeeds and Gemini returns malformed JSON: the retry must not run Codex again (Task 3).
5. An upgrade during an open review must keep its findings and Codex thread (Task 3).

---

### Task 1: `geminiModel` setting

**Files:** Modify `plugins/check-loop/scripts/lib/review-config.mjs`, `plugins/check-loop/scripts/codex-invoke.mjs` (`handleConfig`, `reviewOverrides`, usage text). Test: `tests/orchestration-contract.test.mjs`.

**Produces:** `resolveReviewConfig()` returns `geminiModel: string|null`. CLI option `--gemini-model ID|default`, where `default` saves `null`.

- [ ] **Step 1: Write failing tests** using the file's `workspace(t)` helper:
  - `geminiModel defaults to off`: `w.config().geminiModel === null`.
  - `geminiModel follows normal precedence`: a project value overrides a user value.
  - `--gemini-model default turns Gemini off`: save `gemini-4-neon-high`, then `default`; the result is `null` and a previously saved `model` is unchanged.
  - An empty `--gemini-model ""` fails and leaves the file unchanged.
- [ ] **Step 2: Run** `node --test tests/orchestration-contract.test.mjs`. Expected: the new tests fail with an unknown option or an undefined value.
- [ ] **Step 3: Implement.** Add the key to `SETTING_KEYS`, `DEFAULT_SETTINGS`, and the string-or-null validation. Accept the option in `config` and `round`, not in `turn` or `review`. Human-readable output shows `off` for `null`.
- [ ] **Step 4: Run** the same command. Expected: all pass.

### Task 2: Gemini transport

**Files:** Create `plugins/check-loop/scripts/lib/gemini.mjs`, `tests/gemini.test.mjs`.

**Produces:**
- `protectedPaths(root: string): string[]`: absolute paths of protected files and folders, plus the real path of each symlink.
- `buildGeminiSettings({ root, kind, home }): object`
- `runGeminiTurn(root, { resumeThreadId, prompt, model, outputSchema, kind, timeoutMs, env, onProgress }): Promise<{ status, error, threadId, model: null, effort: null, requestedModel, response }>`. `response` is the JSON string of `structured_output`.
- `getGeminiAvailability({ model, env }): { available, version, modelListed, detail }`

Decisions:
- Protected names, matched without case: names containing `.env`, `.secret`, or `credentials`, and any folder named `secrets`. Walk the filesystem so ignored files and nested repositories are included. Skip `.git` and `node_modules`. More than 200,000 entries throws, so the turn fails closed.
- Home folders denied: `.ssh`, `.aws`, `.gnupg`, `.gemini`, `.codex`, `.claude`, `.kube`, `.config/gh`, `.config/gcloud`, `.netrc`, `.npmrc`.
- Allow: `read_file(*)`, plus `read_url(*)` when `kind` is `research`. Deny: `write_file(*)`, `command(*)`, `mcp(*)`, `execute_url(*)`, `download_url(*)`, one `read_file(<path>)` per protected path, and `read_url(*)` unless `kind` is `research`.
- Arguments: `--no-server --sandbox --disable-slash-commands --model M --output-format json --json-schema FILE --settings FILE`, plus `--conversation ID` on resume. Never `--print` (it takes the next argument as the prompt), `--mode`, or `--dangerously-skip-permissions`. The prompt goes to stdin.
- Temporary schema and settings files are mode `0600` in a new temporary folder that is always removed.
- Settle at most 2 seconds after process exit even if stdout stays open. On timeout, send SIGTERM to the process group, then SIGKILL after 5 seconds.

- [ ] **Step 1: Write failing tests.** Put a fake `agy` Node script on `env.PATH` that records its arguments, stdin, and settings file, then prints a canned envelope.
  - `sends the prompt on stdin with deny rules`: asserts the arguments above, that stdin equals the prompt, and that no forbidden flag is present.
  - `read_url is allowed only for research`.
  - `protected files are re-listed every turn`: run once, create `sub/.env.local`, run again; only the second settings file denies it.
  - `a symlink to a protected file denies both paths`: `notes.txt` links to `.env`; both paths are denied. Also cover a link named `.env` that points to a file outside the workspace.
  - `non-success is an incomplete review`, one case each: exit 1; `status: "ERROR"`; missing `structured_output`; non-JSON stdout; a different `conversation_id` on resume. Each gives `status: 1` and a nonempty `error`.
  - `finishes when a child holds stdout open`: settles in under 5 seconds.
  - `timeout stops the process`: `timeoutMs: 300` gives `status: 1`, an error matching `/timed out/`, and the process is gone.
  - `missing agy names the fix`: with an empty `PATH`, the error matches `/agy.*not found/i`.
- [ ] **Step 2: Run** `node --test tests/gemini.test.mjs`. Expected: fails because the module is missing.
- [ ] **Step 3: Implement** the four exports.
- [ ] **Step 4: Run** the same command. Expected: all pass.

### Task 3: Two reviewers in one ledger

**Files:** Modify `plugins/check-loop/scripts/lib/review-loop.mjs`. Test: create `tests/panel.test.mjs`; leave the assertions in `tests/review-loop.test.mjs` unchanged.

**Consumes:** the `runGeminiTurn` result shape and `settings.geminiModel`.

**Produces:**
- `runReviewRound(options)` keeps `transport` (Codex) and adds `geminiTransport`, `dropGemini: boolean`, and `reviewers` (replaces `reviewer`). Each transport also receives `kind`.
- Run state: `reviewers: { codex: { threadId, model, effort }, gemini: null | { threadId, requestedModel, dropped } }`.
- Findings add `raisedBy: string[]` and `confirmedBy: string[]`. `blockerView` includes `raisedBy`.
- Results keep `reviewer` (Codex) and add `reviewers`.
- `migrateReviewers(state)`: exported for Task 4. It converts a stored `reviewer` to `reviewers.codex` with Gemini off and gives old findings `raisedBy: ["codex"]`. `RUN_VERSION` stays 1.

Rules:
- Run both transports in parallel and wait for both. Gemini is active when `settings.geminiModel` is set and it has not been dropped. Active Gemini without a `geminiTransport` throws.
- Round 1 prompts are identical. Replace "Act as Codex, the" with "Act as the" so no model identity is hardcoded.
- Apply all `prior` entries first, then new findings, Codex before Gemini.
- A `prior` entry counts only from a reviewer in `raisedBy`. Any `NOT_ADDRESSED` wins. A finding becomes `addressed` when every non-dropped reviewer in `raisedBy` has confirmed. A new ACCEPT or COUNTER clears `confirmedBy`.
- Two new findings with the same fingerprint in one round become one with both names. If only the second can block, use its evidence fields and make the finding blocking.
- A finding raised only by a dropped Gemini cannot be confirmed by Codex; it stays `UNCONFIRMED`.
- The confirm, rejected, and settled lists in a closure prompt contain only that reviewer's findings. When Gemini is active, add `Fixes made for another reviewer (context only):` with IDs and titles.
- If exactly one reviewer fails or returns invalid output, save the valid one to `<run key>.partial.json` with its round, reviewer, requested model, and prompt hash. Reuse it only when all four match. Delete it once the round is recorded. Record nothing else, and name the failed reviewer in the error.
- Outcomes add ` — GEMINI DROPPED` after any unconfirmed-fix text.
- `renderReport` adds a table when Gemini took part: `| Reviewer | Round | Blockers | Notes | Fixes confirmed |`.

- [ ] **Step 1: Write failing tests** with one fake transport per reviewer:
  - `round 1 prompts are identical and run in parallel`: each fake waits until the other has started.
  - `the same finding from both becomes one`: one blocker with `raisedBy` of `["codex", "gemini"]`.
  - `a blocking duplicate promotes a note`: Codex reports it as INFERENCE, Gemini as VERIFIED; it blocks with Gemini's evidence.
  - `both must confirm a shared finding`: Codex ADDRESSED and Gemini NOT_ADDRESSED leaves it pending; both ADDRESSED converges.
  - `a reviewer cannot confirm the other's finding`: Codex marks Gemini's F2 ADDRESSED; F2 stays unconfirmed.
  - `closure prompts keep the other reviewer's evidence out`: Gemini's prompt has the Codex fix title but not its evidence or reason.
  - `Gemini failure is not approval`: Codex approves and Gemini gives `status: 1`; the result has `next: "retry"`, an error matching `/gemini/i`, and `loadRun()` is `null`.
  - `retry reruns only the failed reviewer`: run it for a failed status and for malformed JSON; Codex is called once in total and the sidecar is gone afterward.
  - `a changed plan discards the saved response`: editing the plan before the retry calls Codex again.
  - `dropping Gemini is labeled`: the outcome is `CONVERGED — GEMINI DROPPED` and Gemini is not called again.
  - `an existing run migrates`: rewrite a saved run to the old shape; the next round resumes `thread-1`, keeps F1, and never calls Gemini.
- [ ] **Step 2: Run** `node --test tests/panel.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Change `applyReview(run, outputs, { round, closeout })` to take `outputs: { codex, gemini? }`.
- [ ] **Step 4: Run** `node --test tests/panel.test.mjs tests/review-loop.test.mjs`. Expected: all pass.

### Task 4: Execution reviews and CLI

**Files:** Modify `plugins/check-loop/scripts/lib/step.mjs`, `plugins/check-loop/scripts/codex-invoke.mjs` (`handleRound`, `handleStep`, `handleSetup`, usage). Test: `tests/step.test.mjs`, `tests/orchestration-contract.test.mjs`.

**Consumes:** `runGeminiTurn`, `getGeminiAvailability`, `migrateReviewers`, and the new `runReviewRound` options.

**Produces:** `runStepRound(options)` accepts `geminiTransport` and `dropGemini`. Execution state stores `settings.geminiModel` and `reviewers`. The CLI adds `--drop-gemini` to `round` and `step`.

- [ ] **Step 1: Write failing tests:**
  - `each reviewer keeps one thread across steps`: step 2 resumes both thread IDs from step 1.
  - `geminiModel is frozen for an execution`: changing the config after `beginStep` does not change the model used.
  - `dropping Gemini lasts for the execution`: drop it in step 1; step 2 never calls it and its outcome is labeled.
  - `an old execution file continues with Codex only`.
  - `round runs both CLIs`: run `codex-invoke.mjs round` with fake `agy` and `codex` executables on `PATH`; the JSON lists both reviewers.
  - `setup checks agy only when Gemini is on`: with it on and `agy` missing, setup fails and names `agy`; with it off, `agy` is not mentioned.
- [ ] **Step 2: Run** `node --test tests/step.test.mjs tests/orchestration-contract.test.mjs`. Expected: the new tests fail.
- [ ] **Step 3: Implement.** Prefix progress lines with `[codex]` or `[gemini]`. Setup reports whether the model is listed, not that access is guaranteed.
- [ ] **Step 4: Run** `node --test tests/`. Expected: all pass.

### Task 5: Skills, docs, version, live check

**Files:** Modify the four `plugins/check-loop/skills/*/SKILL.md` files, `CLAUDE.md`, `README.md`, `.claude-plugin/marketplace.json` (two values), `plugins/check-loop/plugin.json`, `package.json`.

- [ ] **Step 1: Update the skills.** `check-loop`, `research`, and `execute`: wait for the full round before editing; check each finding's evidence whoever raised it; use `--drop-gemini` only when the user chooses it; show the reviewer table in the final report. `settings`: document `--gemini-model`, that it is off by default, and that `agy` must be signed in.
- [ ] **Step 2: Update `CLAUDE.md` and the README.** Cover the setting, transport, redaction for both reviewers, the requested-model wording, and the limit on reads outside the workspace. State that Gemini sends review content to Google. Credit `claude-prism` and Theo's `council` as prior art.
- [ ] **Step 3: Set version `5.4.0`** in all four locations and in the `CLAUDE.md` version line.
- [ ] **Step 4: Live permission check** in a temporary folder with dummy secrets, using `runGeminiTurn` and `gemini-4-neon-low`, on a new and a resumed conversation. A file write, a shell command, a `.env` read, and a read through a symlink to `.env` must all be denied; a normal file must be readable. If any protected action succeeds, stop and tell the user.
- [ ] **Step 5: Live review** of a small sample plan with one planted defect through `codex-invoke.mjs round --gemini-model gemini-4-neon-high`, using a temporary `CLAUDE_CONFIG_DIR`. Both reviewers must return valid output. Repeat the Gemini turn with a prompt over 200 KB.
- [ ] **Step 6: Run in parallel:** `node --test tests/`; `claude plugin validate ./plugins/check-loop`; `claude plugin validate ./.claude-plugin/marketplace.json`; `node --check` on each changed `.mjs`; `git diff --check`. Expected: all succeed.
- [ ] **Step 7: Turn it on for the user** with `config --gemini-model gemini-4-neon-high` at user scope, show the resulting config, and ask for approval to commit.
