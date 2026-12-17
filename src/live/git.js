import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd, ...args) {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}

export const BRANCH_PREFIX = "swirl";
export const branchFor = (key) => `${BRANCH_PREFIX}/${key}`;
export const worktreeFor = (config, key) => join(config.stateDir, "worktrees", key);

/** The branch every fix starts from: the target's checked-out branch (its default branch). */
export async function baseRef(config) {
  return git(config.targetDir, "rev-parse", "--abbrev-ref", "HEAD");
}

async function clearWorktree(config, dir) {
  if (existsSync(dir)) {
    await git(config.targetDir, "worktree", "remove", "--force", dir).catch(() => rmSync(dir, { recursive: true, force: true }));
  }
  await git(config.targetDir, "worktree", "prune");
  mkdirSync(join(config.stateDir, "worktrees"), { recursive: true });
}

/** node_modules and the built frontend are linked from the target so tests run without a reinstall. */
function linkShared(config, dir) {
  for (const shared of ["node_modules", "dist"]) {
    const source = join(config.targetDir, shared);
    if (existsSync(source) && !existsSync(join(dir, shared))) symlinkSync(source, join(dir, shared), "dir");
  }
}

/**
 * A clean, isolated checkout for one finding: worktree at .state/worktrees/<key>, on branch
 * swirl/<key>, reset to `startAt` (the base, or a previous attempt's commit on a retry).
 * Repeatable, so a retried or resumed step always starts from the same place.
 */
export async function freshWorktree(config, key, { startAt } = {}) {
  const dir = worktreeFor(config, key);
  const base = await baseRef(config);
  await clearWorktree(config, dir);
  // The branch may still be checked out by a worktree from an older state directory: free it.
  for (const other of await worktreesOnBranch(config, branchFor(key))) {
    if (other !== dir) await git(config.targetDir, "worktree", "remove", "--force", other).catch(() => {});
  }
  await git(config.targetDir, "worktree", "add", "--force", "-B", branchFor(key), dir, startAt ?? base);
  linkShared(config, dir);
  return { dir, branch: branchFor(key), base };
}

async function worktreesOnBranch(config, branch) {
  const list = await git(config.targetDir, "worktree", "list", "--porcelain");
  return list
    .split("\n\n")
    .filter((block) => block.includes(`branch refs/heads/${branch}`))
    .map((block) => /^worktree (.+)$/m.exec(block)?.[1])
    .filter(Boolean);
}

/** A detached checkout of `ref` (used for the SonarQube baseline and baseline test runs). */
export async function detachedWorktree(config, name, ref) {
  const dir = worktreeFor(config, `_${name}`);
  if (existsSync(join(dir, ".git")) && (await git(dir, "rev-parse", "HEAD").catch(() => "")) === (await git(config.targetDir, "rev-parse", ref))) {
    return { dir };
  }
  await clearWorktree(config, dir);
  await git(config.targetDir, "worktree", "add", "--force", "--detach", dir, ref);
  linkShared(config, dir);
  return { dir };
}

/** Files the fix changed relative to the base (ignored paths such as the linked folders never show). */
export async function changedFiles(dir, base) {
  const tracked = await git(dir, "diff", "--name-only", base);
  const untracked = await git(dir, "ls-files", "--others", "--exclude-standard");
  return [...new Set([...tracked.split("\n"), ...untracked.split("\n")])].filter(Boolean);
}

export async function commitAll(dir, message) {
  await git(dir, "add", "-A");
  const staged = await git(dir, "diff", "--cached", "--name-only");
  if (!staged) return null;
  await git(dir, "-c", "user.name=Swirl Night Shift", "-c", "user.email=swirl@users.noreply.github.com", "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

export async function diffStat(dir, base) {
  return git(dir, "diff", "--stat", base);
}

export async function diffText(dir, base) {
  return git(dir, "diff", base);
}
