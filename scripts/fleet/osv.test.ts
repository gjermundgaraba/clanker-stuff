import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { parseHolds } from "./holds.ts";
import { parseLockfile } from "./lockfiles.ts";
import {
  EXIT_NEW_ADVISORIES,
  newFindings,
  queryBatch,
  renderOsvScan,
  scanLockfiles,
} from "./osv.ts";

// Why: garaba-home's lockfile at a425c7a, the commit before 6cb5809 (its PR
// #5), still had hono 4.11.4, which a working scanner has to catch.
const HISTORICAL_LOCKFILE = path.join(
  import.meta.dirname,
  "fixtures/garaba-home-a425c7a/pnpm-lock.yaml"
);

const HONO_ADVISORY = "GHSA-q5qw-h33p-qvwr";

const OSV_TIMEOUT = 60_000;

const historical = async () => [
  {
    file: "pnpm-lock.yaml",
    repo: "garaba-home",
    text: await readFile(HISTORICAL_LOCKFILE, "utf-8"),
  },
];

const honoHold = (advisories: readonly string[]) =>
  parseHolds(`holds:
  - package: hono
    scope: [garaba-home]
    reason: planted for the test
    revisit: never
    advisories: [${advisories.join(", ")}]
`);

describe("parseLockfile", () => {
  it("reads both documents of a pnpm 12 lockfile", async () => {
    const names = parseLockfile(
      "pnpm-lock.yaml",
      await readFile(HISTORICAL_LOCKFILE, "utf-8")
    ).map(({ name, version }) => `${name}@${version}`);

    expect(names).toContain("@pnpm/exe.linux-x64@12.21.0");
    expect(names).toContain("hono@4.11.4");
  });
});

describe("queryBatch", () => {
  it("follows a result's page token until OSV has no more", async () => {
    const pages = new Map([
      ["", { results: [{ next_page_token: "p2", vulns: [{ id: "A" }] }, {}] }],
      ["p2", { results: [{ next_page_token: "p3", vulns: [{ id: "B" }] }] }],
      ["p3", { results: [{ vulns: [{ id: "C" }] }] }],
    ]);

    const fakeFetch = async (_url: string, { body }: { body: string }) => {
      const token = /"page_token":"(?<token>\w+)"/u.exec(body)?.groups?.[
        "token"
      ];

      return await Promise.resolve(Response.json(pages.get(token ?? "")));
    };

    vi.stubGlobal("fetch", fakeFetch);

    const ids = await queryBatch([
      { ecosystem: "npm", name: "paged", version: "1.0.0" },
      { ecosystem: "npm", name: "clean", version: "1.0.0" },
    ]);

    vi.unstubAllGlobals();

    expect(ids).toStrictEqual([["A", "B", "C"], []]);
  });
});

describe("scanLockfiles", () => {
  it(
    "reports hono 4.11.4 with its HIGH advisory, as new, when no hold acknowledges it",
    async () => {
      const scan = await scanLockfiles(await historical(), []);

      const hono = newFindings(scan).find(
        ({ id, name }) => name === "hono" && id === HONO_ADVISORY
      );

      expect(hono).toMatchObject({
        fixed: "4.12.4",
        repo: "garaba-home",
        severity: "HIGH",
        version: "4.11.4",
      });
    },
    OSV_TIMEOUT
  );

  it(
    "lists an acknowledged advisory and keeps every other one new",
    async () => {
      const scan = await scanLockfiles(
        await historical(),
        honoHold([HONO_ADVISORY])
      );

      const hono = scan.findings.filter(({ name }) => name === "hono");
      const acknowledged = hono.filter(({ hold }) => hold !== undefined);

      expect(acknowledged.map(({ id }) => id)).toStrictEqual([HONO_ADVISORY]);
      expect(
        newFindings(scan).filter(({ name }) => name === "hono")
      ).toHaveLength(hono.length - 1);

      const report = renderOsvScan(scan);

      const [, acknowledgedSection = ""] = report.split(
        "Acknowledged, still present"
      );

      expect(acknowledgedSection).toContain(
        `hono@4.11.4 · HIGH · ${HONO_ADVISORY}`
      );
      expect(acknowledgedSection).toContain("held: planted for the test");
    },
    OSV_TIMEOUT
  );
});

const runOsv = async (holds: string, lockfile = HISTORICAL_LOCKFILE) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "fleet-osv-"));
  const holdsFile = path.join(directory, "holds.yaml");

  await writeFile(holdsFile, holds);

  const { status, stdout } = spawnSync(
    process.execPath,
    [
      path.join(import.meta.dirname, "osv.ts"),
      "--holds",
      holdsFile,
      "--lockfile",
      `garaba-home=${lockfile}`,
    ],
    { encoding: "utf-8" }
  );

  return { code: status, stdout };
};

describe("the osv command", () => {
  it(
    "exits loud when one advisory is not acknowledged",
    async () => {
      const { code, stdout } = await runOsv(`holds:
  - package: hono
    scope: [garaba-home]
    reason: planted for the test
    revisit: never
    advisories: [${HONO_ADVISORY}]
`);

      expect(code).toBe(EXIT_NEW_ADVISORIES);

      const [newSection = "", acknowledgedSection = ""] = stdout.split(
        "Acknowledged, still present"
      );

      expect(newSection).toMatch(/^- garaba-home · npm hono@4\.11\.4 · /mu);
      expect(newSection).not.toContain(HONO_ADVISORY);
      expect(acknowledgedSection).toContain(
        `hono@4.11.4 · HIGH · ${HONO_ADVISORY} · fixed in 4.12.4`
      );
    },
    OSV_TIMEOUT
  );

  it(
    "exits quiet when nothing is new",
    async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "fleet-osv-"));
      const lockfile = path.join(directory, "pnpm-lock.yaml");

      await writeFile(
        lockfile,
        "lockfileVersion: '9.0'\npackages:\n  semver@7.8.6:\n    resolution: {integrity: sha512-x}\n"
      );

      const { code, stdout } = await runOsv("holds: []\n", lockfile);

      expect(stdout).toContain("(0):\n- none");
      expect(code).toBe(0);
    },
    OSV_TIMEOUT
  );
});
