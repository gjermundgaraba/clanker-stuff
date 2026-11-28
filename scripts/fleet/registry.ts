import semver from "semver";
import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";

const NPM_REGISTRY = "https://registry.npmjs.org";

export const RangesSchema = Type.Optional(
  Type.Record(Type.String(), Type.String())
);

const ManifestSchema = Type.Object({
  dependencies: RangesSchema,
  deprecated: Type.Optional(Type.Unknown()),
  optionalDependencies: RangesSchema,
  peerDependencies: RangesSchema,
});

export type Manifest = Static<typeof ManifestSchema>;

const PackumentSchema = Type.Object({
  time: Type.Record(Type.String(), Type.String()),
  versions: Type.Record(Type.String(), ManifestSchema),
});

export interface Release {
  readonly version: string;
  readonly published: string;
  readonly deprecated: boolean;
  readonly manifest: Manifest;
}

export interface Registry {
  readonly cutoff: Date;
  readonly releases: (name: string) => Promise<readonly Release[] | undefined>;
  readonly manifest: (
    name: string,
    version: string
  ) => Promise<Manifest | undefined>;
  readonly toolReleases: (
    tool: string
  ) => Promise<readonly string[] | undefined>;
}

const memoize = <T>(load: (key: string) => Promise<T>) => {
  const cache = new Map<string, Promise<T>>();

  return async (key: string) => {
    const cached = cache.get(key) ?? load(key);

    cache.set(key, cached);

    return await cached;
  };
};

const GithubReleasesSchema = Type.Array(
  Type.Object({
    draft: Type.Boolean(),
    prerelease: Type.Boolean(),
    published_at: Type.Union([Type.String(), Type.Null()]),
    tag_name: Type.String(),
  })
);

const NodeIndexSchema = Type.Array(
  Type.Object({ date: Type.String(), version: Type.String() })
);

const ZigIndexSchema = Type.Record(
  Type.String(),
  Type.Object({ date: Type.Optional(Type.String()) })
);

const GoIndexSchema = Type.Array(
  Type.Object({ stable: Type.Boolean(), version: Type.String() })
);

// Why: go.dev's release index carries no dates, so a report against a past
// cutoff can name a Go release that came out after it.
export const UNDATED_TOOLS = new Set(["go"]);

const GITHUB_TOOLS = new Map([
  ["just", "casey/just"],
  ["minisign", "jedisct1/minisign"],
  ["rust", "rust-lang/rust"],
]);

const TAG_PREFIX = /^[^\d]*/u;

const getJson = async (url: string): Promise<unknown> => {
  const response = await fetch(url);

  if (response.status === 404) {
    return undefined;
  }

  if (!response.ok) {
    throw new Error(`${url} answered ${String(response.status)}`);
  }

  return await response.json();
};

// Why: a cutoff in the past must see only what existed then, so each answer is
// limited to versions published before it. npm's `time` field and each tool's
// release dates make that possible.
export const createRegistry = (cutoff = new Date()): Registry => {
  const before = (date: string) => new Date(date) < cutoff;

  const releases = memoize(async (name: string) => {
    const json = await getJson(`${NPM_REGISTRY}/${name.replace("/", "%2f")}`);

    if (json === undefined) {
      return undefined;
    }

    const { time, versions } = Value.Parse(PackumentSchema, json);

    return Object.entries(versions).flatMap(([version, manifest]) => {
      const published = time[version];

      return published !== undefined &&
        before(published) &&
        semver.valid(version) !== null
        ? [
            {
              deprecated: manifest.deprecated !== undefined,
              manifest,
              published,
              version,
            },
          ]
        : [];
    });
  });

  const versionManifest = memoize(async (key: string) => {
    const json = await getJson(`${NPM_REGISTRY}/${key}`);

    return json === undefined ? undefined : Value.Parse(ManifestSchema, json);
  });

  const manifest = async (name: string, version: string) =>
    await versionManifest(`${name.replace("/", "%2f")}/${version}`);

  const githubReleases = async (repository: string) => {
    const json = await getJson(
      `https://api.github.com/repos/${repository}/releases?per_page=100`
    );

    return json === undefined
      ? undefined
      : Value.Parse(GithubReleasesSchema, json).flatMap(
          ({ draft, prerelease, published_at: published, tag_name: tag }) =>
            !draft && !prerelease && published !== null && before(published)
              ? [tag.replace(TAG_PREFIX, "")]
              : []
        );
  };

  const toolReleases = memoize(async (tool: string) => {
    if (tool === "node") {
      const json = await getJson("https://nodejs.org/dist/index.json");

      return Value.Parse(NodeIndexSchema, json).flatMap(({ date, version }) =>
        before(`${date}T23:59:59Z`) ? [version.replace(TAG_PREFIX, "")] : []
      );
    }

    if (tool === "go") {
      const json = await getJson("https://go.dev/dl/?mode=json&include=all");

      return Value.Parse(GoIndexSchema, json).flatMap(({ stable, version }) =>
        stable ? [version.replace(TAG_PREFIX, "")] : []
      );
    }

    if (tool === "zig") {
      const json = await getJson("https://ziglang.org/download/index.json");

      return Object.entries(Value.Parse(ZigIndexSchema, json)).flatMap(
        ([version, { date }]) =>
          date !== undefined && before(`${date}T23:59:59Z`) ? [version] : []
      );
    }

    const repository = tool.startsWith("github:")
      ? tool.slice("github:".length)
      : GITHUB_TOOLS.get(tool);

    return repository === undefined
      ? undefined
      : await githubReleases(repository);
  });

  return { cutoff, manifest, releases, toolReleases };
};
