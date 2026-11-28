import path from "node:path";

import { isMap, isScalar, parseAllDocuments } from "yaml";

export type Ecosystem = "crates.io" | "Go" | "npm" | "PyPI";

export interface Dependency {
  readonly ecosystem: Ecosystem;
  readonly name: string;
  readonly version: string;
}

const LOCKFILE_NAMES = new Set([
  "Cargo.lock",
  "go.mod",
  "pnpm-lock.yaml",
  "uv.lock",
]);

export const isLockfile = (file: string) =>
  LOCKFILE_NAMES.has(path.posix.basename(file));

// Why: `repos/` holds vendored upstream source kept for reading, such as
// clankersuite's repos/foldkit, and `fixtures/` holds test inputs, such as the
// historical garaba-home lockfile. Nothing installs from either.
export const isInstalled = (file: string) =>
  !file.split("/").some((part) => part === "repos" || part === "fixtures");

const SEMVER_PREFIX = /^\d+\.\d+\.\d+/u;

const PEER_SUFFIX = /\(.*$/u;

const splitPnpmKey = (key: string) => {
  const bare = key.replace(PEER_SUFFIX, "");
  const at = bare.lastIndexOf("@");

  return at <= 0
    ? undefined
    : { name: bare.slice(0, at), version: bare.slice(at + 1) };
};

const mapKeys = (node: unknown): string[] =>
  isMap(node)
    ? node.items.flatMap(({ key }) =>
        isScalar(key) ? [String(key.value)] : []
      )
    : [];

// Why: pnpm 12 writes two YAML documents. The first holds only pnpm itself and
// the second the real graph, which GitHub's dependency graph cannot read.
const pnpmPackages = (file: string, text: string): Dependency[] =>
  parseAllDocuments(text).flatMap((document) => {
    const [error] = document.errors;

    if (error !== undefined) {
      throw new Error(`${file} does not parse: ${error.message}`);
    }

    return ["packages", "snapshots"].flatMap((section) =>
      mapKeys(document.get(section)).flatMap((key) => {
        const split = splitPnpmKey(key);

        return split !== undefined && SEMVER_PREFIX.test(split.version)
          ? [{ ecosystem: "npm" as const, ...split }]
          : [];
      })
    );
  });

interface TomlPackage {
  readonly name: string;
  readonly version: string;
  readonly source: string;
}

const TOML_KEY = /^(?<key>name|version|source) = (?<value>.+)$/u;

// Why: reads only the top-level `name`, `version` and `source` keys of each
// `[[package]]` table, which is all uv.lock and Cargo.lock need here.
const tomlPackages = (text: string): TomlPackage[] => {
  const packages: TomlPackage[] = [];
  let current: Map<string, string> | undefined;

  const flush = () => {
    const name = current?.get("name");
    const version = current?.get("version");

    if (name !== undefined && version !== undefined) {
      packages.push({ name, source: current?.get("source") ?? "", version });
    }
  };

  for (const line of text.split("\n")) {
    if (line.startsWith("[")) {
      flush();
      current = line.trim() === "[[package]]" ? new Map() : undefined;
      continue;
    }

    const groups = TOML_KEY.exec(line)?.groups;

    if (current !== undefined && groups !== undefined) {
      const { key = "", value = "" } = groups;

      current.set(key, key === "source" ? value : value.replaceAll('"', ""));
    }
  }

  flush();

  return packages;
};

const GO_COMMENT = /\/\/.*$/u;

const GO_SINGLE_REQUIRE = /^require\s+(?<spec>.+)$/u;

const WHITESPACE = /\s+/u;

const goRequires = (text: string): Dependency[] => {
  const requires: Dependency[] = [];
  let inBlock = false;

  for (const raw of text.split("\n")) {
    const line = raw.replace(GO_COMMENT, "").trim();

    if (line === "require (" || (inBlock && line === ")")) {
      inBlock = line !== ")";
      continue;
    }

    const spec = inBlock
      ? line
      : GO_SINGLE_REQUIRE.exec(line)?.groups?.["spec"];

    const [name, version] = spec?.split(WHITESPACE) ?? [];

    if (name !== undefined && version?.startsWith("v") === true) {
      requires.push({ ecosystem: "Go", name, version: version.slice(1) });
    }
  }

  return requires;
};

export const parseLockfile = (file: string, text: string): Dependency[] => {
  const name = path.posix.basename(file);

  switch (name) {
    case "Cargo.lock": {
      return tomlPackages(text)
        .filter(({ source }) => source.startsWith('"registry+'))
        .map(({ name: crate, version }) => ({
          ecosystem: "crates.io",
          name: crate,
          version,
        }));
    }

    case "go.mod": {
      return goRequires(text);
    }

    case "pnpm-lock.yaml": {
      return pnpmPackages(file, text);
    }

    case "uv.lock": {
      return tomlPackages(text)
        .filter(({ source }) => source.includes("registry ="))
        .map(({ name: project, version }) => ({
          ecosystem: "PyPI",
          name: project,
          version,
        }));
    }

    default: {
      throw new Error(`${file} is not a lockfile this scanner reads`);
    }
  }
};
