import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { runCommand } from "./process.mjs";

function git(cwd, args) {
  return runCommand("git", args, { cwd });
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.error?.code === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0 && symbolic.stdout.trim().startsWith("refs/remotes/origin/")) {
    return symbolic.stdout.trim().replace("refs/remotes/origin/", "");
  }
  for (const candidate of ["main", "master", "trunk"]) {
    if (git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]).status === 0) return candidate;
    if (git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]).status === 0) return `origin/${candidate}`;
  }
  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

function isDirty(cwd) {
  return git(cwd, ["status", "--porcelain"]).stdout.trim().length > 0;
}

/**
 * Fingerprint of the checkout: HEAD, tracked changes, and untracked files by size
 * and modification time. Reads only; null when it cannot be determined.
 */
export function workspaceState(cwd) {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.error || top.status !== 0) return null;
  const root = top.stdout.trim();
  const parts = [["rev-parse", "HEAD"], ["diff", "HEAD", "--no-ext-diff", "--binary"], ["ls-files", "-o", "--exclude-standard", "-z"]]
    .map((args) => spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
  if (parts.some((part) => part.error || part.status !== 0)) return null;
  const hash = createHash("sha256").update(root).update(parts[0].stdout).update(parts[1].stdout);
  for (const name of parts[2].stdout.split("\0").filter(Boolean)) {
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    hash.update(`${name}\0${stat?.size}\0${stat?.mtimeMs}\0`);
  }
  return hash.digest("hex");
}

/** Choose the native review target: working tree when dirty or asked, otherwise a branch diff. */
export function resolveReviewTarget(cwd, { base = null, scope = "auto" } = {}) {
  ensureGitRepository(cwd);
  if (base) return { mode: "branch", baseRef: base };
  if (scope === "working-tree") return { mode: "working-tree" };
  if (!["auto", "branch"].includes(scope)) {
    throw new Error(`Unsupported review scope "${scope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`);
  }
  if (scope === "auto" && isDirty(cwd)) return { mode: "working-tree" };
  return { mode: "branch", baseRef: detectDefaultBranch(cwd) };
}
