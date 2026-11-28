import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const OWNER = "gjermundgaraba";

export const FLEET = [
  "clanker-stuff",
  "clankerbox",
  "clankerbox-templates",
  "clankercreds",
  "clankerhands",
  "clankermem",
  "clankermux",
  "clankerpedia",
  "clankersuite",
  "clankerusage",
  "durable-clanker",
  "durable-effect-streams",
  "effect-actions",
  "effect-domain",
  "effect-durable-streams",
  "garaba-home",
  "garaba-home-deployer",
  "strata",
  "terminus-mcp",
  "upup",
  "wtf",
] as const;

export const DEFAULT_CACHE_DIR = path.join(
  os.homedir(),
  ".cache",
  "clanker-fleet"
);

export interface Snapshot {
  readonly repo: string;
  readonly commit: string;
  readonly files: readonly string[];
  readonly read: (file: string) => string;
}

const git = (gitDir: string, args: readonly string[]) =>
  execFileSync("git", ["--git-dir", gitDir, ...args], {
    encoding: "utf-8",
    maxBuffer: 256 * 1024 * 1024,
  });

export interface SnapshotOptions {
  readonly cacheDir: string;
  readonly before?: Date;
}

// Why: each repo is read from its own bare clone, so a dirty or switched
// checkout under ../repos never changes what is scanned.
export const snapshotRepo = (
  repo: string,
  { before, cacheDir }: SnapshotOptions
): Snapshot => {
  const gitDir = path.join(cacheDir, `${repo}.git`);

  if (existsSync(gitDir)) {
    git(gitDir, [
      "fetch",
      "--quiet",
      "--prune",
      "origin",
      "+refs/heads/*:refs/heads/*",
    ]);
  } else {
    mkdirSync(cacheDir, { recursive: true });
    execFileSync("git", [
      "clone",
      "--quiet",
      "--bare",
      "--filter=blob:none",
      `https://github.com/${OWNER}/${repo}`,
      gitDir,
    ]);
  }

  const commit = git(
    gitDir,
    before === undefined
      ? ["rev-parse", "HEAD"]
      : [
          "rev-list",
          "-1",
          "--first-parent",
          `--before=${before.toISOString()}`,
          "HEAD",
        ]
  ).trim();

  if (commit === "") {
    throw new Error(`${repo} has no commit before ${before?.toISOString()}`);
  }

  const files = git(gitDir, ["ls-tree", "-r", "--name-only", commit])
    .split("\n")
    .filter((file) => file !== "");

  return {
    commit,
    files,
    read: (file) => git(gitDir, ["show", `${commit}:${file}`]),
    repo,
  };
};
