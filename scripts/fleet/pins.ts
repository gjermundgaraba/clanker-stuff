import path from "node:path";

import semver from "semver";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parse, parseAllDocuments } from "yaml";

import { isInstalled } from "./lockfiles.ts";
import type { Snapshot } from "./repos.ts";

export type PinSource = "npm" | "tool";

export interface Pin {
  readonly repo: string;
  readonly file: string;
  readonly source: PinSource;
  readonly name: string;
  readonly spec: string;
  readonly current: string;
}

export interface LockedEntry {
  readonly repo: string;
  readonly file: string;
  readonly parentName: string;
  readonly parentVersion: string;
  readonly name: string;
  readonly version: string;
}

export interface OwnPackage {
  readonly repo: string;
  readonly name: string;
}

export interface RepoPins {
  readonly pins: readonly Pin[];
  readonly locked: readonly LockedEntry[];
  readonly own: readonly OwnPackage[];
}

const Ranges = Type.Optional(Type.Record(Type.String(), Type.String()));

const PackageJsonSchema = Type.Object({
  dependencies: Ranges,
  devDependencies: Ranges,
  devEngines: Type.Optional(
    Type.Object({
      packageManager: Type.Optional(
        Type.Object({ name: Type.String(), version: Type.String() })
      ),
    })
  ),
  name: Type.Optional(Type.String()),
  optionalDependencies: Type.Optional(
    Type.Record(Type.String(), Type.String())
  ),
  packageManager: Type.Optional(Type.String()),
  private: Type.Optional(Type.Boolean()),
});

const CatalogSchema = Type.Record(
  Type.String(),
  Type.Union([Type.String(), Type.Number()])
);

const WorkspaceSchema = Type.Object({
  catalog: Type.Optional(CatalogSchema),
  catalogs: Type.Optional(Type.Record(Type.String(), CatalogSchema)),
});

const ImporterDependencies = Type.Optional(
  Type.Record(
    Type.String(),
    Type.Object({ specifier: Type.String(), version: Type.String() })
  )
);

const LockDocumentSchema = Type.Object({
  importers: Type.Optional(
    Type.Record(
      Type.String(),
      Type.Object({
        dependencies: ImporterDependencies,
        devDependencies: ImporterDependencies,
        optionalDependencies: ImporterDependencies,
      })
    )
  ),
  overrides: Type.Optional(Type.Record(Type.String(), Type.String())),
  snapshots: Type.Optional(
    Type.Record(
      Type.String(),
      Type.Union([
        Type.Null(),
        Type.Object({
          dependencies: Ranges,
          optionalDependencies: Ranges,
        }),
      ])
    )
  ),
});

const PEER_SUFFIX = /\(.*$/u;

const bareVersion = (version: string) => version.replace(PEER_SUFFIX, "");

const splitKey = (key: string) => {
  const bare = bareVersion(key);
  const at = bare.lastIndexOf("@");

  return { name: bare.slice(0, at), version: bare.slice(at + 1) };
};

const isRegistrySpec = (spec: string) =>
  semver.validRange(spec, { loose: true }) !== null;

const readCatalogs = (snapshot: Snapshot, file: string) => {
  const catalogs = new Map<string, Map<string, string>>();

  if (!snapshot.files.includes(file)) {
    return catalogs;
  }

  const workspace = Value.Parse(WorkspaceSchema, parse(snapshot.read(file)));
  const named = Object.entries(workspace.catalogs ?? {});

  for (const [catalog, entries] of [
    ["default", workspace.catalog ?? {}] as const,
    ...named,
  ]) {
    const map = catalogs.get(catalog) ?? new Map<string, string>();

    for (const [name, spec] of Object.entries(entries)) {
      map.set(name, String(spec));
    }

    catalogs.set(catalog, map);
  }

  return catalogs;
};

interface Lock {
  readonly file: string;
  readonly importers: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

const readLock = (snapshot: Snapshot, file: string) => {
  const importers = new Map<string, Map<string, string>>();
  const locked: LockedEntry[] = [];
  const overridden = new Set<string>();

  for (const document of parseAllDocuments(snapshot.read(file))) {
    const lock = Value.Parse(LockDocumentSchema, document.toJSON());

    for (const key of Object.keys(lock.overrides ?? {})) {
      overridden.add(key.replace(/@\*$/u, ""));
    }

    for (const [importer, groups] of Object.entries(lock.importers ?? {})) {
      const resolved = importers.get(importer) ?? new Map<string, string>();

      for (const group of [
        groups.dependencies,
        groups.devDependencies,
        groups.optionalDependencies,
      ]) {
        for (const [name, { version }] of Object.entries(group ?? {})) {
          resolved.set(name, bareVersion(version));
        }
      }

      importers.set(importer, resolved);
    }

    for (const [key, snapshotEntry] of Object.entries(lock.snapshots ?? {})) {
      const parent = splitKey(key);

      const dependencies = {
        ...snapshotEntry?.dependencies,
        ...snapshotEntry?.optionalDependencies,
      };

      for (const [name, version] of Object.entries(dependencies)) {
        const bare = bareVersion(version);

        if (!overridden.has(name) && semver.valid(bare) !== null) {
          locked.push({
            file,
            name,
            parentName: parent.name,
            parentVersion: parent.version,
            repo: snapshot.repo,
            version: bare,
          });
        }
      }
    }
  }

  return { lock: { file, importers }, locked };
};

const nearestLock = (locks: readonly Lock[], file: string) =>
  locks
    .filter(({ file: lockFile }) => {
      const directory = path.posix.dirname(lockFile);

      return directory === "." || file.startsWith(`${directory}/`);
    })
    .toSorted((a, b) => b.file.length - a.file.length)[0];

const PACKAGE_MANAGER = /^pnpm@(?<version>[^+\s]+)/u;

const RUN_CONTINUATION = /\\\n/gu;

const RUN_PACKAGE =
  /(?:^|\s)(?<name>(?:@[\w.-]+\/)?[a-z][\w.-]*)@(?<version>\d+\.\d+\.\d+[\w.+-]*)/gu;

const dockerfilePins = (snapshot: Snapshot, file: string): Pin[] =>
  snapshot
    .read(file)
    .replaceAll(RUN_CONTINUATION, " ")
    .split("\n")
    .filter((line) => line.startsWith("RUN ") && /\b(?:npm|pnpm)\b/u.test(line))
    .flatMap((line) =>
      [...line.matchAll(RUN_PACKAGE)].flatMap(({ groups }) =>
        groups?.["name"] === undefined || groups["version"] === undefined
          ? []
          : [
              {
                current: groups["version"],
                file,
                name: groups["name"],
                repo: snapshot.repo,
                source: "npm" as const,
                spec: groups["version"],
              },
            ]
      )
    );

const TOML_STRING = /^"?(?<key>[^"=\s]+)"?\s*=\s*"(?<value>[^"]+)"/u;

const tomlStrings = (text: string, table: string) => {
  const values = new Map<string, string>();
  let inTable = false;

  for (const line of text.split("\n")) {
    if (line.startsWith("[")) {
      inTable = line.trim() === `[${table}]`;
      continue;
    }

    const groups = TOML_STRING.exec(line.trim())?.groups;

    if (inTable && groups?.["key"] !== undefined) {
      values.set(groups["key"], groups["value"] ?? "");
    }
  }

  return values;
};

const toolPin = (
  snapshot: Snapshot,
  file: string,
  name: string,
  version: string
): Pin => ({
  current: version,
  file,
  name,
  repo: snapshot.repo,
  source: "tool",
  spec: version,
});

const toolchainPins = (snapshot: Snapshot): Pin[] =>
  snapshot.files.filter(isInstalled).flatMap((file) => {
    const base = path.posix.basename(file);

    if (base === ".node-version") {
      return [toolPin(snapshot, file, "node", snapshot.read(file).trim())];
    }

    if (base === "mise.toml") {
      return [...tomlStrings(snapshot.read(file), "tools")].map(
        ([name, version]) => toolPin(snapshot, file, name, version)
      );
    }

    if (base === "rust-toolchain.toml") {
      const channel = tomlStrings(snapshot.read(file), "toolchain").get(
        "channel"
      );

      return channel === undefined
        ? []
        : [toolPin(snapshot, file, "rust", channel)];
    }

    if (base.startsWith("Dockerfile")) {
      return dockerfilePins(snapshot, file);
    }

    return [];
  });

const CATALOG_SPEC = /^catalog:(?<name>.*)$/u;

// Why: a package.json counts only when its nearest lockfile installs it as an
// importer, which leaves out eval task workspaces and other fixtures that
// carry a package.json but are never installed.
const manifestPins = (
  snapshot: Snapshot,
  file: string,
  locks: readonly Lock[]
) => {
  const lock = nearestLock(locks, file);

  const lockDirectory =
    lock === undefined ? "." : path.posix.dirname(lock.file);

  const directory = path.posix.dirname(file);

  const importer =
    lockDirectory === "."
      ? directory
      : path.posix.relative(lockDirectory, directory) || ".";

  const resolved = lock?.importers.get(importer);

  if (lock !== undefined && resolved === undefined) {
    return { own: [], pins: [] };
  }

  const manifest = Value.Parse(
    PackageJsonSchema,
    JSON.parse(snapshot.read(file))
  );

  const workspaceFile =
    lockDirectory === "."
      ? "pnpm-workspace.yaml"
      : `${lockDirectory}/pnpm-workspace.yaml`;

  const catalogs = readCatalogs(snapshot, workspaceFile);
  const pins: Pin[] = [];

  for (const [name, declared] of Object.entries({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.optionalDependencies,
  })) {
    const catalog = CATALOG_SPEC.exec(declared)?.groups?.["name"];

    const spec =
      catalog === undefined
        ? declared
        : catalogs.get(catalog === "" ? "default" : catalog)?.get(name);

    const current =
      resolved?.get(name) ??
      (spec === undefined ? undefined : semver.minVersion(spec)?.version);

    if (
      spec !== undefined &&
      current !== undefined &&
      isRegistrySpec(spec) &&
      semver.valid(current) !== null
    ) {
      pins.push({
        current,
        file: catalog === undefined ? file : workspaceFile,
        name,
        repo: snapshot.repo,
        source: "npm",
        spec,
      });
    }
  }

  const packageManager =
    manifest.devEngines?.packageManager?.name === "pnpm"
      ? manifest.devEngines.packageManager.version
      : PACKAGE_MANAGER.exec(manifest.packageManager ?? "")?.groups?.[
          "version"
        ];

  if (packageManager !== undefined) {
    pins.push({
      current: packageManager,
      file,
      name: "pnpm",
      repo: snapshot.repo,
      source: "npm",
      spec: packageManager,
    });
  }

  const own =
    manifest.private === true || manifest.name === undefined
      ? []
      : [{ name: manifest.name, repo: snapshot.repo }];

  return { own, pins };
};

const uniquePins = (pins: readonly Pin[]) => [
  ...new Map(
    pins.map((pin) => [`${pin.file}\u0000${pin.name}\u0000${pin.current}`, pin])
  ).values(),
];

export const readRepoPins = (snapshot: Snapshot): RepoPins => {
  const lockFiles = snapshot.files.filter(
    (file) =>
      path.posix.basename(file) === "pnpm-lock.yaml" && isInstalled(file)
  );

  const reads = lockFiles.map((file) => readLock(snapshot, file));
  const locks = reads.map(({ lock }) => lock);

  const manifests = snapshot.files
    .filter(
      (file) =>
        path.posix.basename(file) === "package.json" && isInstalled(file)
    )
    .map((file) => manifestPins(snapshot, file, locks));

  return {
    locked: reads.flatMap(({ locked }) => locked),
    own: manifests.flatMap(({ own }) => own),
    pins: uniquePins([
      ...manifests.flatMap(({ pins }) => pins),
      ...toolchainPins(snapshot),
    ]),
  };
};
