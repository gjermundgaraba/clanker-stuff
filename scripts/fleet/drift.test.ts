import { beforeAll, describe, expect, it } from "vite-plus/test";

import { buildDriftReport, readFleet, renderDriftReport } from "./drift.ts";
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
    inputs = await readFleet(DEFAULT_CACHE_DIR, holds, MORNING);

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

// Why: the first weekly report, on 30 Nov, listed `apps` 0.0.1-beta.148 →
// 2.0.0-next.3, a rewrite on another dist-tag, as a routine move. A pin on a
// pre-release line must follow its own track, and must still follow it.
const REPORT_30_NOV = new Date("2026-11-30T06:02:41Z");

const withRelease = (
  registry: Registry,
  name: string,
  version: string
): Registry => ({
  ...registry,
  releases: async (wanted) => {
    const releases = (await registry.releases(wanted)) ?? [];

    const [last] = releases.toSorted((a, b) =>
      b.published.localeCompare(a.published)
    );

    return wanted === name && last !== undefined
      ? [
          ...releases,
          {
            deprecated: false,
            manifest: { ...last.manifest, version },
            published: "2026-11-30T06:00:00.000Z",
            version,
          },
        ]
      : releases;
  },
});

describe.runIf(PROVE)("the drift report on the morning of 30 Nov", () => {
  // Why: without the apps hold, so these test the comparison, not the hold.
  const holds = loadHolds().filter(({ package: name }) => name !== "apps");
  let inputs: Omit<BuildOptions, "holds">;
  let report: DriftReport;

  beforeAll(async () => {
    inputs = await readFleet(DEFAULT_CACHE_DIR, holds, REPORT_30_NOV);

    report = await buildDriftReport({ ...inputs, holds });
  }, REPORT_TIMEOUT);

  it("does not move the apps beta onto the 2.0 next line", () => {
    expect(
      report.consumers.filter(({ name }) => name === "apps")
    ).toStrictEqual([]);
  });

  it("still follows the @ampcode/plugin dated snapshots", () => {
    expect(report.consumers).toContainEqual(
      expect.objectContaining({
        current: "0.0.0-20261127001236-g46bc8e0",
        latest: "0.0.0-20261130001456-g2ce7ea8",
        name: "@ampcode/plugin",
        repo: "clankerhands",
      })
    );
  });

  it.each([
    ["apps", "0.0.1-beta.148", "0.0.1-beta.149"],
    ["xstate", "6.0.0-beta.6", "6.0.0-beta.7"],
    ["xstate", "6.0.0-beta.6", "6.0.0-rc.1"],
    ["xstate", "6.0.0-beta.6", "6.0.0"],
    ["xstate", "6.0.0-beta.6", "7.0.0"],
  ])(
    "still names a new %s release on its track: %s → %s",
    async (name, current, version) => {
      const built = await buildDriftReport({
        ...inputs,
        holds: loadHolds(),
        registry: withRelease(inputs.registry, name, version),
      });

      expect(built.consumers).toContainEqual(
        expect.objectContaining({ current, latest: version, name })
      );
    },
    REPORT_TIMEOUT
  );

  it(
    "holds a stable apps 2.0 in garaba-home, with its reason",
    async () => {
      const built = await buildDriftReport({
        ...inputs,
        holds: loadHolds(),
        registry: withRelease(inputs.registry, "apps", "2.0.0"),
      });

      const apps = built.held.find(({ hold }) => hold.package === "apps");

      expect(apps?.items).toContainEqual(
        expect.objectContaining({ current: "0.0.1-beta.148", latest: "2.0.0" })
      );
      expect(
        built.consumers.filter(({ name }) => name === "apps")
      ).toStrictEqual([]);
    },
    REPORT_TIMEOUT
  );
});
