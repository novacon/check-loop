# Gemini as a second independent reviewer

Status: approved 2026-12-30. Target version: 5.4.0.

## Intent

Make check-loop a three-way adversarial review: Codex and Gemini 4 Neon review
independently, and the Claude session checks evidence and decides. The assumed
reason is that a different vendor's model catches things Codex misses.

## Goals

- Gemini takes part in plan, research, and execute reviews.
- One ledger, one adjudication step, and one round cap, as today.
- With Gemini off, behavior is unchanged.

## Non-goals

- Reviewers debating each other, scoring, or voting.
- Gemini in the free-form `turn` or native `review` commands (Codex only).
- More than two external reviewers, or a general provider plugin system.

## Must not happen

- A reviewer changes a file.
- A failed or missing Gemini review counts as approval.
- Two reviewers agreeing is treated as evidence.

## Approaches

| Approach | Trade-off |
| --- | --- |
| **A. Independent panel (chosen by the user)** | Two separate viewpoints; one extra Gemini turn per round |
| B. Panel plus cross-examination | More adversarial; extra turns and longer rounds |
| C. Gemini as tiebreaker | Cheapest; misses anything Codex did not raise |

Prior art:

- `tznthou/claude-prism`: Codex and Gemini side by side, Claude checks each finding.
- Theo's `council` skill (`t3dotgg/tstack`, MIT): three read-only reviewers from
  different providers in parallel. Borrowed: wait for every reviewer before
  editing, and report a per-reviewer, per-round table. Not borrowed: looping
  until every reviewer gives 10/10, because this repo blocks on verified
  evidence, not on scores.

## Design

### Settings

- One new key, `geminiModel`. `null` (default) means off; a model ID such as
  `gemini-4-neon-high` means on. The ID already includes the effort level.
- `config --gemini-model ID|default` saves it; `round --gemini-model` overrides
  it for a new run. It is frozen once a run or execution starts.
- `setup` checks that `agy` is installed and lists the model, only when Gemini is on.

### Transport: `scripts/lib/gemini.mjs`

- Spawns the unmodified `agy` binary with the prompt on stdin, `--model`,
  `--json-schema` (file path), `--output-format json`, `--no-server`,
  `--sandbox`, `--disable-slash-commands`, and `--conversation ID` to resume.
- Always passes `--settings` with deny rules for `write_file(*)`, `command(*)`,
  `mcp(*)`, `execute_url(*)`, and `download_url(*)`. `--mode plan` is not relied
  on: in testing it still wrote a file.
- Before every turn, lists protected files in the workspace (`.env`, secrets,
  credentials) and denies each by exact path, plus common credential folders in
  the home directory. `read_url` is allowed for research reviews only.
- Known limit: `agy` cannot confine reads to one folder. A secret elsewhere on
  disk, outside the listed folders, is protected only by the prompt.
- Success requires exit 0, `status: SUCCESS`, valid `structured_output`, and, on
  resume, the same conversation ID. Everything else is an incomplete review.
- Uses the existing timeout and resolves on process exit.
- `agy` output does not name the model that ran, so results report it as
  `requestedModel`, never as confirmed.

### Review loop

- Both reviewers run in parallel, each with its own persistent thread. Round 1
  prompts are identical and neither sees the other's findings.
- Every finding records which reviewer raised it. IDs stay `F1`, `R1`, `S1`.
- If both raise the same fingerprint in one round, it becomes one finding with
  both names, and both must confirm the fix. Similar findings with different
  titles stay separate.
- Each reviewer confirms or disputes only its own findings. In later rounds it
  also sees the IDs and titles of fixes made for the other reviewer, so the diff
  makes sense.
- The dispute budget stays one per finding, shared by both reviewers.
- New findings are matched only against the same reviewer's earlier ones, so
  neither reviewer can hide or reopen the other's. A waived risk is settled for
  both.
- If one reviewer fails, the round is not recorded. The first response is saved
  to a sidecar file as soon as it arrives. A retry reuses it only for the same
  round, prompt, model, effort, thread, and Git checkout, and says so.
- If Gemini keeps failing, the user may choose `--drop-gemini` for that run. The
  outcome then reads `CONVERGED — GEMINI DROPPED`. This is never automatic.

### State and reporting

- `reviewer` becomes `reviewers.codex` and `reviewers.gemini` in run and
  execution state. Existing files are migrated on load with Gemini off, so
  reviews in progress keep working.
- `report` adds a per-reviewer, per-round table: blockers, notes, fixes confirmed.

### Docs and skills

Update the four skills, `CLAUDE.md`, and the README, and synchronize the four
version values. Redaction rules now cover every reviewer payload, not only Codex.
`site/index.html` has uncommitted user edits and is left alone.

## Verification

- Unit tests with fake transports: merging, own-findings-only confirmation, one
  reviewer failing, sidecar retry, drop, migration, and Gemini-off parity.
- Tests with a fake `agy` executable: arguments, deny rules, bad status, bad
  schema, mismatched conversation, timeout.
- One live Neon check that writes, shell commands, and protected reads are
  denied on both new and resumed conversations. If protected reads cannot be
  denied, stop and raise it before release.

## Tested on 2026-12-30 with agy 1.6.3

- Schema output, resume by ID, and stdin prompts work with `gemini-4-neon-low`.
- Deny rules blocked file writes and shell commands.
- An unknown model exits 1.
- Exact-path deny rules blocked reads of a file and a folder. `regex:` deny rules
  did not block any read. An allow rule for one folder did not stop reads outside
  it, including through a symlink.
- Denied files stay denied through a symlink. Names match exact case, so common
  case variants are denied too; other mixed-case spellings are not.
- `agy` silently truncated a 200 KB prompt near 191 KB and still reported
  success, so prompts over 180,000 bytes are refused.

## Left to the builder

Function names, file layout inside `lib/`, and exact report wording.
