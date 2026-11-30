import { parseArgs } from "node:util";

import semver from "semver";

import { inScope, loadHolds } from "./holds.ts";
import type { Hold } from "./holds.ts";
import {
  compareVersions,
  fleetLockfiles,
  formatFinding,
  newFindings,
  scanLockfiles,
} from "./osv.ts";
import type { OsvScan } from "./osv.ts";
import { readRepoPins } from "./pins.ts";
import type { LockedEntry, Pin, PinSource } from "./pins.ts";
import { createRegistry, UNDATED_TOOLS } from "./registry.ts";
import type { Registry, Release } from "./registry.ts";
import { DEFAULT_CACHE_DIR, FLEET, snapshotRepo } from "./repos.ts";
import type { Snapshot } from "./repos.ts";

export interface Drift {
  readonly repo: string;
  readonly file: string;
  readonly source: PinSource;
  readonly name: string;
  readonly current: string;
  readonly latest: string;
  readonly via: string | undefined;
  readonly undated: boolean;
}

export interface Blocker {
  readonly own: string;
  readonly ownVersion: string;
  readonly ownRepo: string;
  readonly dependency: string;
  readonly range: string;
  readonly kind: "exact pin" | "peer";
  readonly latest: string;
  readonly waiting: readonly Drift[];
}

export interface HeldEntry {
  readonly hold: Hold;
  readonly items: readonly Drift[];
  readonly advisories: OsvScan["findings"];
}

export interface DriftReport {
  readonly cutoff: Date;
  readonly fleet: ReadonlyArray<{ repo: string; commit: string }>;
  readonly releaseFirst: readonly Blocker[];
  readonly consumers: readonly Drift[];
  readonly held: readonly HeldEntry[];
  readonly security: OsvScan;
}

const LOOSE = { includePrerelease: true, loose: true };

const newest = (versions: readonly string[]) =>
  versions.toSorted((a, b) => semver.rcompare(a, b, true))[0];

const preReleaseWord = (version: string) =>
  /^[A-Za-z]*/u.exec(String(semver.prerelease(version, true)?.[0] ?? ""))?.[0];

// Why: `apps` 0.0.1-beta.148 against 2.0.0-next.3 is a rewrite on another
// dist-tag, not a newer beta. A pre-release pin follows any stable release,
// its own line (beta.7, the next dated snapshot) and later stages of its own
// version (6.0.0-rc.1).
const onTrack = (version: string, current: string) =>
  semver.prerelease(version, true) === null ||
  (semver.major(version, true) === semver.major(current, true) &&
    (preReleaseWord(version) === preReleaseWord(current) ||
      semver.coerce(version)?.version === semver.coerce(current)?.version));

// Why: a pin on a pre-release line, such as xstate's 6.0.0 betas, follows
// releases on its track published after it; pre-release order alone ranks a
// `dev` tag above a dated snapshot that came out later. A stable pin follows
// stable ones.
const candidates = (releases: readonly Release[], current: string) => {
  const since = releases.find(({ version }) => version === current)?.published;
  const pinnedToPrerelease = semver.prerelease(current, true) !== null;

  // Why: npm's `apps` latest, 0.8.3, is a different 2014 package; a stable
  // counts for a pre-release pin only once published after the pin.

  return releases.flatMap(({ deprecated, published, version }) =>
    !deprecated &&
    (pinnedToPrerelease
      ? onTrack(version, current) && (since === undefined || published > since)
      : semver.prerelease(version, true) === null)
      ? [version]
      : []
  );
};

const npmVersions = async (registry: Registry, name: string, current: string) =>
  candidates((await registry.releases(name)) ?? [], current);

const latestFor = async (registry: Registry, pin: Pin) => {
  if (pin.source === "npm") {
    return newest(await npmVersions(registry, pin.name, pin.current));
  }

  const current = semver.coerce(pin.current)?.version;

  if (current === undefined) {
    return undefined;
  }

  const releases = (await registry.toolReleases(pin.name)) ?? [];

  const coerced = releases.flatMap((release) => {
    const version = semver.coerce(release)?.version;

    return version === undefined ? [] : [version];
  });

  // Why: a repo moves within its Node major; a new Node major is a decision,
  // not drift.
  return newest(
    pin.name === "node"
      ? coerced.filter(
          (version) => semver.major(version) === semver.major(current)
        )
      : coerced
  );
};

const isNewer = (
  latest: string | undefined,
  current: string
): latest is string => {
  const left = semver.coerce(latest ?? "", { includePrerelease: true });
  const right = semver.coerce(current, { includePrerelease: true });

  return (
    latest !== undefined &&
    left !== null &&
    right !== null &&
    semver.gt(left, right)
  );
};

const scopeOf = (name: string) =>
  name.startsWith("@") ? name.slice(0, name.indexOf("/")) : undefined;

export const familyOf = ({ name, source }: Drift) => {
  if (source === "tool") {
    return "toolchains";
  }

  return name === "effect" ? "@effect" : (scopeOf(name) ?? name);
};

// Why: only a package that lands inside someone else's install can block
// them: one with peers, or one another fleet repo depends on. An app's exact
// pins, such as upup's CLI, hold back no consumer and are its own drift.
const ownBlockers = async (
  registry: Registry,
  own: ReadonlyMap<string, string>,
  pins: readonly Pin[]
): Promise<Array<Omit<Blocker, "waiting">>> => {
  const blockers: Array<Omit<Blocker, "waiting">> = [];

  for (const [name, ownRepo] of own) {
    const releases = (await registry.releases(name)) ?? [];
    const latestVersion = newest(candidates(releases, "0.0.0"));

    const manifest = releases.find(
      ({ version }) => version === latestVersion
    )?.manifest;

    const consumed = pins.some(
      (pin) => pin.name === name && pin.repo !== ownRepo
    );

    if (
      latestVersion === undefined ||
      manifest === undefined ||
      (!consumed && Object.keys(manifest.peerDependencies ?? {}).length === 0)
    ) {
      continue;
    }

    const ranges = [
      ...Object.entries(manifest.peerDependencies ?? {}).map(
        ([dependency, range]) => ({ dependency, kind: "peer" as const, range })
      ),
      ...Object.entries(manifest.dependencies ?? {})
        .filter(([, range]) => semver.valid(range) !== null)
        .map(([dependency, range]) => ({
          dependency,
          kind: "exact pin" as const,
          range,
        })),
    ];

    for (const { dependency, kind, range } of ranges) {
      if (semver.validRange(range, LOOSE) === null) {
        continue;
      }

      const floor = semver.minVersion(range, true)?.version ?? "0.0.0";
      const latest = newest(await npmVersions(registry, dependency, floor));

      if (latest !== undefined && semver.gtr(latest, range, LOOSE)) {
        blockers.push({
          dependency,
          kind,
          latest,
          own: name,
          ownRepo,
          ownVersion: latestVersion,
          range,
        });
      }
    }
  }

  return blockers;
};

const tracked = (pins: readonly Pin[]) => {
  const names = new Set(
    pins.flatMap(({ name, source }) => (source === "npm" ? [name] : []))
  );

  const scopes = new Set([...names].flatMap((name) => scopeOf(name) ?? []));

  return (name: string) => names.has(name) || scopes.has(scopeOf(name) ?? "");
};

// Why: a transitive lockfile entry can sit below what its parent's range
// already admits, like platform-node 4.1.3 under foldkit's `~4.1.0`. No
// manifest shows it, so the parent's published range is read for each one.
const staleEntries = async (
  registry: Registry,
  locked: readonly LockedEntry[],
  isTracked: (name: string) => boolean
): Promise<Drift[]> => {
  const stale = new Map<string, Drift>();

  for (const entry of locked) {
    const key = `${entry.repo}\u0000${entry.name}\u0000${entry.version}`;

    if (stale.has(key) || !isTracked(entry.name)) {
      continue;
    }

    const versions = await npmVersions(registry, entry.name, entry.version);

    if (!isNewer(newest(versions), entry.version)) {
      continue;
    }

    const parent = await registry.manifest(
      entry.parentName,
      entry.parentVersion
    );

    const range =
      parent?.dependencies?.[entry.name] ??
      parent?.optionalDependencies?.[entry.name];

    const latest =
      range === undefined || semver.validRange(range, LOOSE) === null
        ? undefined
        : newest(
            versions.filter((version) =>
              semver.satisfies(version, range, LOOSE)
            )
          );

    if (range !== undefined && isNewer(latest, entry.version)) {
      stale.set(key, {
        current: entry.version,
        file: entry.file,
        latest,
        name: entry.name,
        repo: entry.repo,
        source: "npm",
        undated: false,
        via: `${entry.parentName}@${entry.parentVersion} \`${range}\``,
      });
    }
  }

  return [...stale.values()];
};

const holdFor = (holds: readonly Hold[], drift: Drift) =>
  holds.find(
    (hold) =>
      hold.package === drift.name &&
      inScope(hold, drift.repo, drift.file) &&
      (hold.versions === undefined ||
        (semver.satisfies(drift.current, hold.versions, LOOSE) &&
          !semver.satisfies(drift.latest, hold.versions, LOOSE)))
  );

export interface BuildOptions {
  readonly snapshots: readonly Snapshot[];
  readonly registry: Registry;
  readonly holds: readonly Hold[];
  readonly security: OsvScan;
}

export const buildDriftReport = async ({
  holds,
  registry,
  security,
  snapshots,
}: BuildOptions): Promise<DriftReport> => {
  const repos = snapshots.map(readRepoPins);
  const pins = repos.flatMap(({ pins: repoPins }) => repoPins);

  const own = new Map(
    repos.flatMap(({ own: owned }) =>
      owned.map(({ name, repo }) => [name, repo])
    )
  );

  const drifts: Drift[] = [];

  for (const pin of pins) {
    const latest = await latestFor(registry, pin);

    if (isNewer(latest, pin.current)) {
      drifts.push({
        current: pin.current,
        file: pin.file,
        latest,
        name: pin.name,
        repo: pin.repo,
        source: pin.source,
        undated: pin.source === "tool" && UNDATED_TOOLS.has(pin.name),
        via: undefined,
      });
    }
  }

  drifts.push(
    ...(await staleEntries(
      registry,
      repos.flatMap(({ locked }) => locked),
      tracked(pins)
    ))
  );

  const ownBlocked = await ownBlockers(registry, own, pins);

  const blockers = ownBlocked.map((blocker) => ({
    ...blocker,
    consumers: new Set([
      blocker.ownRepo,
      ...pins
        .filter(({ name }) => name === blocker.own)
        .map(({ repo }) => repo),
    ]),
    waiting: [] as Drift[],
  }));

  const heldItems = new Map<Hold, Drift[]>();
  const consumers: Drift[] = [];

  for (const drift of drifts) {
    const hold = holdFor(holds, drift);

    if (hold !== undefined) {
      heldItems.set(hold, [...(heldItems.get(hold) ?? []), drift]);

      const { versions } = hold;

      if (drift.source === "npm" && versions !== undefined) {
        const releases = await npmVersions(registry, drift.name, drift.current);

        const inRange = newest(
          releases.filter((version) =>
            semver.satisfies(version, versions, LOOSE)
          )
        );

        if (isNewer(inRange, drift.current)) {
          consumers.push({ ...drift, latest: inRange });
        }
      }

      continue;
    }

    const blocker = blockers.find(
      ({ consumers: blocked, dependency }) =>
        dependency === drift.name && blocked.has(drift.repo)
    );

    if (blocker === undefined) {
      consumers.push(drift);
    } else {
      blocker.waiting.push(drift);
    }
  }

  return {
    consumers,
    cutoff: registry.cutoff,
    fleet: snapshots.map(({ commit, repo }) => ({ commit, repo })),
    held: holds.map((hold) => ({
      advisories: security.findings.filter((finding) => finding.hold === hold),
      hold,
      items: heldItems.get(hold) ?? [],
    })),
    releaseFirst: blockers.map(
      ({ consumers: _consumers, ...blocker }) => blocker
    ),
    security,
  };
};

const where = (drift: Drift) =>
  drift.via === undefined
    ? `${drift.repo} \`${drift.file}\``
    : `${drift.repo} lockfile via ${drift.via}`;

const groupMoves = (drifts: readonly Drift[]) => {
  const groups = new Map<string, Drift[]>();

  for (const drift of drifts) {
    const key = `${drift.name}\u0000${drift.current}\u0000${drift.latest}`;

    groups.set(key, [...(groups.get(key) ?? []), drift]);
  }

  return [...groups.values()].map((group) => {
    const [first] = group;
    const byRepo = new Map<string, Drift[]>();

    for (const drift of group) {
      byRepo.set(drift.repo, [...(byRepo.get(drift.repo) ?? []), drift]);
    }

    const places = [...byRepo.values()].map((repoDrifts) => {
      const [shown] = repoDrifts;
      const more = repoDrifts.length - 1;

      return shown === undefined
        ? ""
        : `${where(shown)}${more > 0 ? ` (+${String(more)} more)` : ""}`;
    });

    return `\`${first?.name ?? ""}\` ${first?.current ?? ""} → ${first?.latest ?? ""}${first?.undated === true ? " (release date unknown)" : ""}: ${places.join("; ")}`;
  });
};

const SEVERITY_ORDER = ["CRITICAL", "HIGH", "MODERATE", "LOW"];

const rank = (severity: string) => {
  const index = SEVERITY_ORDER.indexOf(severity);

  return index === -1 ? SEVERITY_ORDER.length : index;
};

const groupFindings = (findings: OsvScan["findings"]) => {
  const groups = new Map<string, Array<OsvScan["findings"][number]>>();

  for (const finding of findings) {
    const key = `${finding.repo} · ${finding.ecosystem} ${finding.name}@${finding.version}`;

    groups.set(key, [...(groups.get(key) ?? []), finding]);
  }

  return [...groups].map(([key, group]) => {
    const [worst] = group.toSorted(
      (a, b) => rank(a.severity) - rank(b.severity)
    );

    const fixes = group.flatMap(({ ecosystem, fixed }) =>
      fixed === undefined ? [] : [{ ecosystem, fixed }]
    );

    const highest = fixes
      .toSorted((a, b) => compareVersions(b.ecosystem, b.fixed, a.fixed))
      .at(0)?.fixed;

    const unfixed = group.length - fixes.length;

    return `- ${key}: ${String(group.length)} advisories, worst ${worst?.severity ?? "unknown"} (${group
      .filter(({ severity }) => severity === worst?.severity)
      .map(({ id }) => id)
      .join(
        ", "
      )}); all fixed by ${highest ?? "none"}${unfixed > 0 ? `, ${String(unfixed)} with no fixed version` : ""}`;
  });
};

export const renderDriftReport = (report: DriftReport) => {
  const families = new Map<string, Drift[]>();

  for (const drift of report.consumers) {
    const family = familyOf(drift);

    families.set(family, [...(families.get(family) ?? []), drift]);
  }

  const fresh = newFindings(report.security);

  const acknowledged = report.security.findings.filter(
    ({ hold }) => hold !== undefined
  );

  return [
    `# Fleet drift report, as of ${report.cutoff.toISOString()}`,
    "",
    `Fleet: ${report.fleet.map(({ commit, repo }) => `${repo} ${commit.slice(0, 7)}`).join(", ")}`,
    "",
    "## 1. Release ours first",
    "",
    ...(report.releaseFirst.length === 0
      ? ["- none"]
      : report.releaseFirst.map(
          (blocker) =>
            `- **${blocker.own} ${blocker.ownVersion}** (${blocker.ownRepo}): ${blocker.kind} \`${blocker.dependency}\` \`${blocker.range}\` blocks ${blocker.latest}. Waiting: ${
              blocker.waiting.length === 0
                ? "no fleet pin"
                : [...new Set(blocker.waiting.map(({ repo }) => repo))].join(
                    ", "
                  )
            }`
        )),
    "",
    "## 2. Consumers can move",
    ...(families.size === 0
      ? ["", "- none"]
      : [...families]
          .toSorted(([a], [b]) => a.localeCompare(b))
          .flatMap(([family, drifts]) => [
            "",
            `### ${family}`,
            "",
            ...groupMoves(drifts).map((line) => `- ${line}`),
          ])),
    "",
    "## 3. Held",
    "",
    ...report.held.flatMap(({ advisories, hold, items }) => [
      `- **\`${hold.package}\`${hold.versions === undefined ? "" : ` ${hold.versions}`}** in ${hold.scope.join(", ")}: ${hold.reason} Revisit: ${hold.revisit}`,
      ...groupMoves(items).map((line) => `  - held back: ${line}`),
      ...advisories.map(
        (finding) => `  - acknowledged: ${formatFinding(finding)}`
      ),
    ]),
    "",
    "## 4. Security",
    "",
    `OSV: ${String(report.security.packages)} package versions from ${String(report.security.lockfiles)} lockfiles.`,
    "",
    `New, not acknowledged (${String(fresh.length)}):`,
    ...(fresh.length === 0 ? ["- none"] : groupFindings(fresh)),
    "",
    `Acknowledged, still present (${String(acknowledged.length)}):`,
    ...(acknowledged.length === 0
      ? ["- none"]
      : acknowledged.map((finding) => `- ${formatFinding(finding)}`)),
  ].join("\n");
};

export const readFleet = async (
  cacheDir: string,
  holds: readonly Hold[],
  before?: Date
) => {
  const snapshots = FLEET.map((repo) => snapshotRepo(repo, cacheDir, before));
  const registry = createRegistry(before);
  const security = await scanLockfiles(fleetLockfiles(snapshots), holds);

  return { registry, security, snapshots };
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      before: { type: "string" },
      "cache-dir": { default: DEFAULT_CACHE_DIR, type: "string" },
      holds: { type: "string" },
    },
  });

  const holds = loadHolds(values.holds);

  const inputs = await readFleet(
    values["cache-dir"],
    holds,
    values.before === undefined ? undefined : new Date(values.before)
  );

  console.log(renderDriftReport(await buildDriftReport({ ...inputs, holds })));
};

if (import.meta.main) {
  await main();
}
