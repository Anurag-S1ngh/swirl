import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function git(cwd, ...args) {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 });
  return stdout.trim();
}

export const branchFor = (key) => `swirl/${key}`;
export const worktreeFor = (config, key) => join(config.stateDir, "worktrees", key);

/** The branch every fix starts from: the target's default branch as it is now. */
export async function baseRef(config) {
  return git(config.targetDir, "rev-parse", "--abbrev-ref", "HEAD");
}

/**
 * A clean, isolated checkout for one finding: worktree at .state/worktrees/<key>, on branch
 * swirl/<key>, reset to the base. Repeatable, so a retried or resumed fix always starts clean.
 * node_modules and the built frontend are linked from the target so tests run without a reinstall.
 */
export async function freshWorktree(config, key) {
  const dir = worktreeFor(config, key);
  const base = await baseRef(config);
  if (existsSync(dir)) {
    await git(config.targetDir, "worktree", "remove", "--force", dir).catch(() => rmSync(dir, { recursive: true, force: true }));
  }
  await git(config.targetDir, "worktree", "prune");
  mkdirSync(join(config.stateDir, "worktrees"), { recursive: true });
  await git(config.targetDir, "worktree", "add", "--force", "-B", branchFor(key), dir, base);
  for (const shared of ["node_modules", "dist"]) {
    const source = join(config.targetDir, shared);
    if (existsSync(source) && !existsSync(join(dir, shared))) symlinkSync(source, join(dir, shared), "dir");
  }
  return { dir, branch: branchFor(key), base };
}

/** Files the fix changed relative to the base, excluding the linked shared folders. */
export async function changedFiles(dir, base) {
  const tracked = await git(dir, "diff", "--name-only", base);
  const untracked = await git(dir, "ls-files", "--others", "--exclude-standard");
  return [...new Set([...tracked.split("\n"), ...untracked.split("\n")])]
    .filter(Boolean)
    .filter((f) => f !== "node_modules" && f !== "dist");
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
