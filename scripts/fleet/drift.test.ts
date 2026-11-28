import { beforeAll, describe, expect, it } from "vite-plus/test";

import {
  buildDriftReport,
  fleetDriftReport,
  renderDriftReport,
} from "./drift.ts";
import type { BuildOptions, DriftReport } from "./drift.ts";
import { loadHolds } from "./holds.ts";
import type { Registry } from "./registry.ts";
import { DEFAULT_CACHE_DIR } from "./repos.ts";

// Why: the fleet includes private repos that CI cannot clone, so this proof
// runs where the fleet is readable: `vp run fleet:prove`, which the weekly
// schedule runs before it posts a report.
const PROVE = process.env["FLEET_PROVE"] === "1";

// Why: the fleet as it stood on the morning of 28 Nov 2026, before that day's
// shared releases. Each expectation below was read from npm and from the
// repos by hand, not from this report's output.
const MORNING = new Date("2026-11-28T14:00:00Z");

const REPORT_TIMEOUT = 600_000;

// Why: the test harness points HOME at a temporary directory, which hides
// git's credentials for the private repos; it is read here, before the harness
// hooks run, and restored while the fleet is fetched.
const REAL_HOME = process.env["HOME"];

const withOxlintPeer = (registry: Registry, range: string): Registry => ({
  ...registry,
  releases: async (name) => {
    const releases = await registry.releases(name);

    return name === "@clanker-stuff/oxlint-config"
      ? releases?.map((release) => ({
          ...release,
          manifest: {
            ...release.manifest,
            peerDependencies: {
              ...release.manifest.peerDependencies,
              "@effect/tsgo": range,
            },
          },
        }))
      : releases;
  },
});

describe.runIf(PROVE)("the drift report on the morning of 28 Nov", () => {
  const holds = loadHolds();
  let inputs: Omit<BuildOptions, "holds">;
  let report: DriftReport;

  beforeAll(async () => {
    const harnessHome = process.env["HOME"];

    process.env["HOME"] = REAL_HOME;

    try {
      inputs = await fleetDriftReport(DEFAULT_CACHE_DIR, holds, MORNING);
    } finally {
      process.env["HOME"] = harnessHome;
    }

    report = await buildDriftReport({ ...inputs, holds });
  }, REPORT_TIMEOUT);

  const blocker = (own: string, dependency: string) =>
    report.releaseFirst.find(
      (item) => item.own === own && item.dependency === dependency
    );

  it("names oxlint-config 0.6.0's tsgo peer as release-first", () => {
    expect(
      blocker("@clanker-stuff/oxlint-config", "@effect/tsgo")
    ).toMatchObject({
      kind: "peer",
      latest: "0.74.1",
      ownVersion: "0.6.0",
      range: ">=0.67.1 <0.74.0",
    });
  });

  it.each([
    ["@codemirror/view", "6.43.15", "6.44.2"],
    ["@codemirror/merge", "6.12.3", "6.13.0"],
    ["@codemirror/commands", "6.11.1", "6.11.2"],
    ["@lezer/common", "1.5.6", "1.5.7"],
    ["@lezer/markdown", "1.8.1", "1.8.2"],
  ])(
    "names components 0.9.1's exact %s pin as release-first",
    (dependency, range, latest) => {
      expect(blocker("@gjermundgaraba/components", dependency)).toMatchObject({
        kind: "exact pin",
        latest,
        ownVersion: "0.9.1",
        range,
      });
    }
  );

  it.each([
    "@earendil-works/chord",
    "@earendil-works/pi-ai",
    "@earendil-works/pi-durable",
  ])(
    "names effect-pi-durable 0.4.0's exact %s 1.5.0 peer against 1.7.0",
    (dependency) => {
      expect(
        blocker("@gjermundgaraba/effect-pi-durable", dependency)
      ).toMatchObject({
        kind: "peer",
        latest: "1.7.0",
        ownVersion: "0.4.0",
        range: "1.5.0",
      });
    }
  );

  it("lists the codex hold as held, not as drift", () => {
    const codex = report.held.find(
      ({ hold }) => hold.package === "@openai/codex"
    );

    expect(codex?.items).toStrictEqual([
      expect.objectContaining({
        current: "0.166.0",
        file: "pi/evals/runtime/Dockerfile",
        latest: "0.172.0",
        repo: "clanker-stuff",
      }),
    ]);
    expect(
      report.consumers.filter(({ name }) => name === "@openai/codex")
    ).toHaveLength(0);
  });

  it.each([
    ["clankersuite", "4.1.3"],
    ["durable-clanker", "4.1.4"],
  ])(
    "names %s's stale platform-node %s lockfile entry inside a range that admits 4.1.7",
    (repo, current) => {
      const stale = report.consumers.find(
        (drift) =>
          drift.repo === repo &&
          drift.name === "@effect/platform-node" &&
          drift.current === current &&
          drift.file === "pnpm-lock.yaml"
      );

      expect(stale?.latest).toBe("4.1.7");
      expect(stale?.via).toContain("~4.1.0");
    }
  );

  it("lists every hold with its reason, acknowledged advisories included", () => {
    const rendered = renderDriftReport(report);
    const [, held = ""] = rendered.split("## 3. Held");

    for (const hold of holds) {
      expect(held).toContain(hold.reason);
    }

    expect(held).toContain(
      "acknowledged: clankerpedia · npm zod@3.25.76 · HIGH · GHSA-mrhx-c7xc-m3w5"
    );
  });

  it(
    "shows codex as drift once its hold is removed",
    async () => {
      const without = holds.filter(
        ({ package: name }) => name !== "@openai/codex"
      );

      const unheld = await buildDriftReport({ ...inputs, holds: without });

      expect(unheld.consumers).toContainEqual(
        expect.objectContaining({
          current: "0.166.0",
          latest: "0.172.0",
          name: "@openai/codex",
          repo: "clanker-stuff",
        })
      );
    },
    REPORT_TIMEOUT
  );

  it(
    "drops the oxlint-config item, and moves tsgo to consumers, once its peer admits 0.74",
    async () => {
      const widened = await buildDriftReport({
        ...inputs,
        holds,
        registry: withOxlintPeer(inputs.registry, ">=0.67.1 <0.75.0"),
      });

      expect(
        widened.releaseFirst.filter(
          ({ own }) => own === "@clanker-stuff/oxlint-config"
        )
      ).toHaveLength(0);
      expect(widened.consumers).toContainEqual(
        expect.objectContaining({ latest: "0.74.1", name: "@effect/tsgo" })
      );
    },
    REPORT_TIMEOUT
  );
});
