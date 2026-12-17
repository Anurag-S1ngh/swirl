import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { git } from "./git.js";

const run = promisify(execFile);

async function gh(...args) {
  const { stdout } = await run("gh", args, { maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

/** GitHub has bad minutes (GraphQL 5xx, timeouts): retry a call a few times with backoff. */
export async function withRetries(fn, { tries = 4, delayMs = 15_000, sleepFn = sleep } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= tries) throw error;
      await sleepFn(delayMs * attempt);
    }
  }
}

/**
 * The repository PRs go to. Always passed explicitly: on a fork, gh would otherwise default to the
 * upstream repository, and Swirl must never open anything there.
 */
export function prRepo(config) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(config.github.repo ?? "")) throw new Error(`invalid GitHub repo "${config.github.repo}"`);
  return config.github.repo;
}

/** Existing PR for a branch, open ones first. Draft or not, merged or closed: never open a second. */
export async function findPr(config, branch) {
  const out = await gh("pr", "list", "--repo", prRepo(config), "--head", branch, "--state", "all", "--json", "number,url,state,isDraft", "--limit", "10");
  const prs = JSON.parse(out || "[]");
  return prs.find((p) => p.state === "OPEN") ?? prs[0] ?? null;
}

/** Push the branch to the fork. Force is safe: the branch belongs to Swirl and is rebuilt on retries. */
export async function pushBranch(config, dir, branch) {
  const remote = await git(dir, "remote", "get-url", config.github.remote);
  if (!remote.includes(prRepo(config))) throw new Error(`remote ${config.github.remote} (${remote}) is not ${prRepo(config)}`);
  await withRetries(() => git(dir, "push", "--force", "--quiet", config.github.remote, `HEAD:refs/heads/${branch}`));
}

/** Open (or reuse) a draft PR. Idempotent: looks the branch up first. */
export async function openDraftPr(config, { dir, branch, base, title, body }) {
  await pushBranch(config, dir, branch);
  const existing = await withRetries(() => findPr(config, branch));
  if (existing) return { ...existing, reused: true };
  const bodyDir = join(config.stateDir, "pr-bodies");
  mkdirSync(bodyDir, { recursive: true });
  const bodyFile = join(bodyDir, `${branch.replaceAll("/", "_")}.md`);
  writeFileSync(bodyFile, body);
  // A create that errors may still have created the PR, so each retry looks it up first.
  await withRetries(async () => {
    if (await findPr(config, branch)) return;
    await gh("pr", "create", "--repo", prRepo(config), "--draft", "--base", base, "--head", branch, "--title", title, "--body-file", bodyFile);
  });
  const created = await withRetries(() => findPr(config, branch));
  if (!created) throw new Error(`PR for ${branch} was created but cannot be found`);
  return { ...created, reused: false };
}

/** Branches that already have an open PR on the fork (one call, for the whole queue). */
export async function openPrBranches(config) {
  const out = await withRetries(() => gh("pr", "list", "--repo", prRepo(config), "--state", "open", "--json", "headRefName,url", "--limit", "500"));
  return new Map(JSON.parse(out || "[]").map((pr) => [pr.headRefName, pr.url]));
}
