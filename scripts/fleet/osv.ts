import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import semver from "semver";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

import { inScope, loadHolds } from "./holds.ts";
import type { Hold } from "./holds.ts";
import { isInstalled, isLockfile, parseLockfile } from "./lockfiles.ts";
import type { Dependency, Ecosystem } from "./lockfiles.ts";
import { DEFAULT_CACHE_DIR, FLEET, snapshotRepo } from "./repos.ts";
import type { Snapshot } from "./repos.ts";

const OSV_API = "https://api.osv.dev/v1";

// Why: OSV's querybatch accepts at most 1000 queries per request.
const BATCH_SIZE = 1000;

const VULN_FETCH_CONCURRENCY = 8;

export const EXIT_NEW_ADVISORIES = 3;

export interface Lockfile {
  readonly repo: string;
  readonly file: string;
  readonly text: string;
}

export interface Finding {
  readonly repo: string;
  readonly files: readonly string[];
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly version: string;
  readonly id: string;
  readonly aliases: readonly string[];
  readonly severity: string;
  readonly fixed: string | undefined;
  readonly summary: string;
  readonly hold: Hold | undefined;
}

export interface OsvScan {
  readonly lockfiles: number;
  readonly packages: number;
  readonly findings: readonly Finding[];
}

const BatchResponseSchema = Type.Object({
  results: Type.Array(
    Type.Object({
      next_page_token: Type.Optional(Type.String()),
      vulns: Type.Optional(Type.Array(Type.Object({ id: Type.String() }))),
    })
  ),
});

const RangeEventSchema = Type.Object({
  fixed: Type.Optional(Type.String()),
  introduced: Type.Optional(Type.String()),
  last_affected: Type.Optional(Type.String()),
});

const VulnSchema = Type.Object({
  affected: Type.Optional(
    Type.Array(
      Type.Object({
        package: Type.Optional(
          Type.Object({ ecosystem: Type.String(), name: Type.String() })
        ),
        ranges: Type.Optional(
          Type.Array(
            Type.Object({
              events: Type.Array(RangeEventSchema),
              type: Type.String(),
            })
          )
        ),
      })
    )
  ),
  aliases: Type.Optional(Type.Array(Type.String())),
  database_specific: Type.Optional(
    Type.Object({ severity: Type.Optional(Type.String()) })
  ),
  id: Type.String(),
  severity: Type.Optional(
    Type.Array(Type.Object({ score: Type.String(), type: Type.String() }))
  ),
  summary: Type.Optional(Type.String()),
});

type OsvVuln = Static<typeof VulnSchema>;

const fetchJson = async (url: string, body?: unknown): Promise<unknown> => {
  const response = await fetch(
    url,
    body === undefined
      ? {}
      : {
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
          method: "POST",
        }
  );

  if (!response.ok) {
    throw new Error(`OSV ${url} answered ${String(response.status)}`);
  }

  const json: unknown = await response.json();

  return json;
};

interface PendingQuery {
  readonly index: number;
  readonly pageToken: string | undefined;
}

// Why: OSV pages a result with `next_page_token` when a package has many
// advisories; each such query is asked again with the token until none is left.
export const queryBatch = async (
  dependencies: readonly Dependency[]
): Promise<string[][]> => {
  const ids = dependencies.map((): string[] => []);

  let pending: PendingQuery[] = dependencies.map((_, index) => ({
    index,
    pageToken: undefined,
  }));

  while (pending.length > 0) {
    const next: PendingQuery[] = [];

    for (let start = 0; start < pending.length; start += BATCH_SIZE) {
      const batch = pending.slice(start, start + BATCH_SIZE);

      const queries = batch.map(({ index, pageToken }) => {
        const dependency = dependencies[index];

        return {
          package: { ecosystem: dependency?.ecosystem, name: dependency?.name },
          version: dependency?.version,
          ...(pageToken === undefined ? {} : { page_token: pageToken }),
        };
      });

      const { results } = Value.Parse(
        BatchResponseSchema,
        await fetchJson(`${OSV_API}/querybatch`, { queries })
      );

      if (results.length !== batch.length) {
        throw new Error(
          `OSV answered ${String(results.length)} results for ${String(batch.length)} queries`
        );
      }

      for (const [position, result] of results.entries()) {
        const query = batch[position];

        if (query !== undefined) {
          ids[query.index]?.push(...(result.vulns ?? []).map(({ id }) => id));

          if (result.next_page_token !== undefined) {
            next.push({
              index: query.index,
              pageToken: result.next_page_token,
            });
          }
        }
      }
    }

    pending = next;
  }

  return ids;
};

interface Pep440Part {
  readonly isText: boolean;
  readonly number: number;
  readonly text: string;
}

const PEP440_PART = /(?<number>\d+)|(?<text>[a-z]+)/gu;

const pep440Parts = (version: string): Pep440Part[] =>
  [...version.toLowerCase().matchAll(PEP440_PART)].map(({ groups }) => ({
    isText: groups?.["number"] === undefined,
    number: Number(groups?.["number"] ?? 0),
    text: groups?.["text"] ?? "",
  }));

// Why: a pre-release tag such as `rc` sorts below the release it precedes, so
// a text part is lower than a number part and lower than a missing part.
const comparePep440 = (left: string, right: string): number => {
  const [a, b] = [pep440Parts(left), pep440Parts(right)];

  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const [x, y] = [a[index], b[index]];

    if (x === undefined) {
      return y?.isText === true ? 1 : -1;
    }

    if (y === undefined) {
      return x.isText ? -1 : 1;
    }

    if (x.isText !== y.isText) {
      return x.isText ? -1 : 1;
    }

    const order = x.isText
      ? x.text.localeCompare(y.text)
      : Math.sign(x.number - y.number);

    if (order !== 0) {
      return order;
    }
  }

  return 0;
};

export const compareVersions = (
  ecosystem: Ecosystem,
  left: string,
  right: string
): number =>
  ecosystem === "PyPI"
    ? comparePep440(left, right)
    : semver.compare(left, right, { loose: true });

const normalizeName = (ecosystem: Ecosystem, name: string) =>
  ecosystem === "PyPI" ? name.toLowerCase().replaceAll(/[-_.]+/gu, "-") : name;

const rangeFix = (
  events: ReadonlyArray<Static<typeof RangeEventSchema>>,
  { ecosystem, version }: Dependency
): string | undefined => {
  let introduced: string | undefined;

  for (const event of events) {
    introduced = event.introduced ?? introduced;

    const end = event.fixed ?? event.last_affected;

    if (introduced !== undefined && end !== undefined) {
      const afterStart =
        introduced === "0" ||
        compareVersions(ecosystem, version, introduced) >= 0;

      if (afterStart && compareVersions(ecosystem, version, end) < 0) {
        return event.fixed;
      }

      introduced = undefined;
    }
  }

  return undefined;
};

export const fixedVersion = (
  vuln: OsvVuln,
  dependency: Dependency
): string | undefined =>
  (vuln.affected ?? [])
    .filter(
      (affected) =>
        affected.package?.ecosystem === dependency.ecosystem &&
        normalizeName(dependency.ecosystem, affected.package.name) ===
          normalizeName(dependency.ecosystem, dependency.name)
    )
    .flatMap(({ ranges }) => ranges ?? [])
    .filter(({ type }) => type !== "GIT")
    .flatMap(({ events }) => rangeFix(events, dependency) ?? [])
    .toSorted((a, b) => compareVersions(dependency.ecosystem, a, b))[0];

const fetchVulns = async (ids: readonly string[]) => {
  const vulns = new Map<string, OsvVuln>();

  for (let start = 0; start < ids.length; start += VULN_FETCH_CONCURRENCY) {
    const fetched = await Promise.all(
      ids
        .slice(start, start + VULN_FETCH_CONCURRENCY)
        .map(async (id) =>
          Value.Parse(
            VulnSchema,
            await fetchJson(`${OSV_API}/vulns/${encodeURIComponent(id)}`)
          )
        )
    );

    for (const vuln of fetched) {
      vulns.set(vuln.id, vuln);
    }
  }

  return vulns;
};

const dependencyKey = ({ ecosystem, name, version }: Dependency) =>
  `${ecosystem}\u0000${name}\u0000${version}`;

const acknowledgingHold = (
  holds: readonly Hold[],
  repo: string,
  files: readonly string[],
  dependency: Dependency,
  ids: readonly string[]
) =>
  holds.find(
    (hold) =>
      hold.package === dependency.name &&
      files.some((file) => inScope(hold, repo, file)) &&
      (hold.versions === undefined ||
        semver.satisfies(dependency.version, hold.versions, {
          includePrerelease: true,
          loose: true,
        })) &&
      (hold.advisories ?? []).some((advisory) => ids.includes(advisory))
  );

const ghsaFirst = (a: string, b: string) =>
  Number(b.startsWith("GHSA-")) - Number(a.startsWith("GHSA-")) ||
  a.localeCompare(b);

// Why: one advisory often comes under several IDs, such as a GHSA and a
// PYSEC. Keep one per alias group, preferring the GHSA, which has a severity.
const distinctVulns = (
  ids: readonly string[],
  vulns: ReadonlyMap<string, OsvVuln>
) => {
  const kept: OsvVuln[] = [];

  for (const id of ids.toSorted(ghsaFirst)) {
    const vuln = vulns.get(id);

    const duplicate = kept.some(
      (other) =>
        other.aliases?.includes(id) === true ||
        vuln?.aliases?.includes(other.id) === true
    );

    if (vuln !== undefined && !duplicate) {
      kept.push(vuln);
    }
  }

  return kept;
};

const severityOf = (
  vuln: OsvVuln,
  vulns: ReadonlyMap<string, OsvVuln>
): string =>
  vuln.database_specific?.severity ??
  (vuln.aliases ?? [])
    .map((alias) => vulns.get(alias)?.database_specific?.severity)
    .find((severity) => severity !== undefined) ??
  vuln.severity?.[0]?.score ??
  "unknown";

export const scanLockfiles = async (
  lockfiles: readonly Lockfile[],
  holds: readonly Hold[]
): Promise<OsvScan> => {
  const filesByRepo = new Map<string, Map<string, Set<string>>>();
  const unique = new Map<string, Dependency>();

  for (const { file, repo, text } of lockfiles) {
    const repoFiles = filesByRepo.get(repo) ?? new Map<string, Set<string>>();

    for (const dependency of parseLockfile(file, text)) {
      const key = dependencyKey(dependency);

      unique.set(key, dependency);
      repoFiles.set(key, (repoFiles.get(key) ?? new Set()).add(file));
    }

    filesByRepo.set(repo, repoFiles);
  }

  const dependencies = [...unique.values()];
  const idsPerDependency = await queryBatch(dependencies);
  const vulns = await fetchVulns([...new Set(idsPerDependency.flat())]);
  const findings: Finding[] = [];

  for (const [index, dependency] of dependencies.entries()) {
    for (const vuln of distinctVulns(idsPerDependency[index] ?? [], vulns)) {
      const aliases = (vuln.aliases ?? []).filter((alias) => alias !== vuln.id);

      for (const [repo, repoFiles] of filesByRepo) {
        const files = [...(repoFiles.get(dependencyKey(dependency)) ?? [])];

        if (files.length > 0) {
          findings.push({
            ...dependency,
            aliases,
            files: files.toSorted(),
            fixed: fixedVersion(vuln, dependency),
            hold: acknowledgingHold(holds, repo, files, dependency, [
              vuln.id,
              ...aliases,
            ]),
            id: vuln.id,
            repo,
            severity: severityOf(vuln, vulns),
            summary: vuln.summary ?? "",
          });
        }
      }
    }
  }

  return {
    findings: findings.toSorted(
      (a, b) =>
        a.repo.localeCompare(b.repo) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id)
    ),
    lockfiles: lockfiles.length,
    packages: dependencies.length,
  };
};

export const fleetLockfiles = (snapshots: readonly Snapshot[]): Lockfile[] =>
  snapshots.flatMap((snapshot) =>
    snapshot.files
      .filter((file) => isLockfile(file) && isInstalled(file))
      .map((file) => ({
        file,
        repo: snapshot.repo,
        text: snapshot.read(file),
      }))
  );

export const formatFinding = (finding: Finding) =>
  [
    finding.repo,
    `${finding.ecosystem} ${finding.name}@${finding.version}`,
    finding.severity,
    finding.id,
    finding.fixed === undefined
      ? "no fixed version"
      : `fixed in ${finding.fixed}`,
    finding.files.join(", "),
  ].join(" · ");

export const newFindings = (scan: OsvScan) =>
  scan.findings.filter(({ hold }) => hold === undefined);

export const renderOsvScan = (scan: OsvScan) => {
  const fresh = newFindings(scan);
  const acknowledged = scan.findings.filter(({ hold }) => hold !== undefined);

  return [
    `OSV: ${String(scan.packages)} package versions from ${String(scan.lockfiles)} lockfiles.`,
    "",
    `New advisories, not acknowledged in scripts/fleet/holds.yaml (${String(fresh.length)}):`,
    ...(fresh.length === 0
      ? ["- none"]
      : fresh.map((finding) => `- ${formatFinding(finding)}`)),
    "",
    `Acknowledged, still present (${String(acknowledged.length)}):`,
    ...(acknowledged.length === 0
      ? ["- none"]
      : acknowledged.map(
          (finding) =>
            `- ${formatFinding(finding)} · held: ${finding.hold?.reason ?? ""}`
        )),
  ].join("\n");
};

const localLockfile = (entry: string): Lockfile => {
  const [repo = "", file = ""] = entry.split("=");

  return { file, repo, text: readFileSync(file, "utf-8") };
};

const main = async () => {
  const { values } = parseArgs({
    options: {
      before: { type: "string" },
      "cache-dir": { default: DEFAULT_CACHE_DIR, type: "string" },
      holds: { type: "string" },
      lockfile: { multiple: true, type: "string" },
    },
  });

  const holds = loadHolds(values.holds);

  const snapshots =
    values.lockfile === undefined
      ? FLEET.map((repo) =>
          snapshotRepo(repo, {
            cacheDir: values["cache-dir"],
            ...(values.before === undefined
              ? {}
              : { before: new Date(values.before) }),
          })
        )
      : [];

  const lockfiles =
    values.lockfile === undefined
      ? fleetLockfiles(snapshots)
      : values.lockfile.map(localLockfile);

  const scan = await scanLockfiles(lockfiles, holds);

  if (snapshots.length > 0) {
    console.log(
      `Fleet at: ${snapshots.map(({ commit, repo }) => `${repo} ${commit.slice(0, 7)}`).join(", ")}`
    );
  }

  console.log(renderOsvScan(scan));
  process.exitCode = newFindings(scan).length > 0 ? EXIT_NEW_ADVISORIES : 0;
};

if (import.meta.main) {
  await main();
}
