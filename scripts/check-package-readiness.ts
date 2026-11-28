#!/usr/bin/env node
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";

import { Type } from "typebox";
import { Value } from "typebox/value";

import { readWorkspacePackages } from "./workspace-packages.ts";

const TypeOnlyExportSchema = Type.Object(
  { types: Type.String() },
  { additionalProperties: false }
);

const SubpathExportsSchema = Type.Record(
  Type.String(),
  Type.Union([Type.String(), TypeOnlyExportSchema])
);

const PI_PROVIDED = new Set([
  "@earendil-works/pi-ai",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
]);

const ROOT_PACKAGE_NAME = "clanker-stuff";

const NODE_VERSION = readFileSync(".node-version", "utf-8").trim();

const EXPECTED_NODE_ENGINE = `>=${NODE_VERSION}`;

const EXPECTED_PACKAGE_MANAGER = "pnpm";

const EXPECTED_LICENSE = "MIT";

const EVALUATION_RUNTIME_DIR = "pi/evals/runtime";

const SKILL_HELPERS_ROOT = "skills/";

const REPOSITORY_URL =
  "git+https://github.com/gjermundgaraba/clanker-stuff.git";

const BUGS_URL = "https://github.com/gjermundgaraba/clanker-stuff/issues";

const HOMEPAGE_PREFIX =
  "https://github.com/gjermundgaraba/clanker-stuff/tree/main/";

const EXPERIMENTAL_README_WARNING = "**Experimental:**";

const BUILD_OUTPUT_DIR = "dist";

const collectRuntimeTsFiles = (
  directory: string,
  files: readonly string[]
): string[] =>
  globSync(
    files.flatMap((entry) => [entry, `${entry}/**/*.ts`]),
    {
      cwd: directory,
      exclude: ["**/.*", "**/node_modules/**", "**/tests/**", "**/*.test.ts"],
    }
  )
    .filter((file) => file.endsWith(".ts"))
    .map((file) => path.join(directory, file));

const importedPiProvidedPackages = (
  directory: string,
  files: readonly string[]
): Set<string> => {
  const imported = new Set<string>();

  const importRe =
    /\b(?:import|export)\b[\s\S]*?\bfrom\s*["'](?<specifier>[^"']+)["']/gu;

  for (const file of collectRuntimeTsFiles(directory, files)) {
    const text = readFileSync(file, "utf-8");

    for (const match of text.matchAll(importRe)) {
      const specifier = match.groups?.["specifier"];

      if (specifier === undefined) {
        continue;
      }

      for (const packageName of PI_PROVIDED) {
        if (
          specifier === packageName ||
          specifier.startsWith(`${packageName}/`)
        ) {
          imported.add(packageName);
          break;
        }
      }
    }
  }

  return imported;
};

const pathExistsForEntry = (packageDirectory: string, entry: string) =>
  entry.includes("*") ||
  entry.includes("?") ||
  existsSync(path.join(packageDirectory, entry));

const errors: string[] = [];

const workspacePackages = readWorkspacePackages();

const sharedRuntimePackages = new Set(
  workspacePackages
    .filter(({ dir }) => dir.startsWith("pi/packages/"))
    .map(({ name }) => name)
);

const rootLicensePath = "LICENSE";

const rootLicense = existsSync(rootLicensePath)
  ? readFileSync(rootLicensePath, "utf-8")
  : undefined;

if (rootLicense === undefined) {
  errors.push("LICENSE: root MIT license file is missing");
}

for (const { dir, packageJson: pkg, packageJsonPath } of workspacePackages) {
  const label = packageJsonPath;
  const isRoot = pkg.name === ROOT_PACKAGE_NAME;

  if (pkg.engines?.node !== EXPECTED_NODE_ENGINE) {
    errors.push(`${label}: expected engines.node ${EXPECTED_NODE_ENGINE}`);
  }

  if (isRoot) {
    if (pkg.private !== true) {
      errors.push(`${label}: root package must stay private`);
    }

    if (pkg.devEngines?.packageManager?.name !== EXPECTED_PACKAGE_MANAGER) {
      errors.push(
        `${label}: expected devEngines.packageManager.name ${EXPECTED_PACKAGE_MANAGER}`
      );
    }

    continue;
  }

  if (pkg.version === undefined || pkg.version.length === 0) {
    errors.push(`${label}: missing version`);
  }

  if (pkg.description === undefined || pkg.description.length === 0) {
    errors.push(`${label}: missing description`);
  }

  if (pkg.license !== EXPECTED_LICENSE) {
    errors.push(`${label}: expected license ${EXPECTED_LICENSE}`);
  }

  if (dir === EVALUATION_RUNTIME_DIR) {
    if (
      pkg.private !== true ||
      pkg.exports !== undefined ||
      pkg.pi !== undefined
    ) {
      errors.push(
        `${label}: evaluation runtime must stay private without public or Pi exports`
      );
    }

    if (
      !existsSync(path.join(dir, "Dockerfile")) ||
      !existsSync("pi/evals/README.md")
    ) {
      errors.push(
        `${label}: evaluation runtime needs its Dockerfile and parent README`
      );
    } else {
      const nodeTags = [
        ...readFileSync(path.join(dir, "Dockerfile"), "utf-8").matchAll(
          /^FROM node:(?<tag>[^\s@]+)/gmu
        ),
      ].map((match) => match.groups?.["tag"]);

      if (
        nodeTags.length === 0 ||
        nodeTags.some((tag) => tag?.split("-")[0] !== NODE_VERSION)
      ) {
        errors.push(
          `${label}: Dockerfile must build FROM node:${NODE_VERSION}, the version in .node-version`
        );
      }
    }

    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      if (
        !PI_PROVIDED.has(name) ||
        (version !== "catalog:" && !/^\d+\.\d+\.\d+$/u.test(version))
      ) {
        errors.push(
          `${label}: evaluation dependencies must be pinned native Pi dependencies`
        );
      }
    }

    continue;
  }

  const packageLicensePath = path.join(dir, "LICENSE");

  if (!existsSync(packageLicensePath)) {
    errors.push(`${label}: missing LICENSE`);
  } else if (
    rootLicense !== undefined &&
    readFileSync(packageLicensePath, "utf-8") !== rootLicense
  ) {
    errors.push(`${label}: LICENSE must match the root LICENSE`);
  }

  if (!existsSync(path.join(dir, "README.md"))) {
    errors.push(`${label}: missing README.md`);
  }

  if (dir.startsWith(SKILL_HELPERS_ROOT)) {
    if (
      pkg.private !== true ||
      pkg.pi !== undefined ||
      pkg.exports !== undefined
    ) {
      errors.push(
        `${label}: skill helpers must stay private without Pi or public exports`
      );
    }

    continue;
  }

  const isExtensionPackage = dir.startsWith("pi/extensions/");

  const isBuiltPackage = pkg.publishConfig?.exports !== undefined;

  if (isBuiltPackage && pkg.files?.includes(BUILD_OUTPUT_DIR) !== true) {
    errors.push(
      `${label}: a package that publishes built exports must list ${BUILD_OUTPUT_DIR} in files`
    );
  }

  const subpathExports = Value.Check(SubpathExportsSchema, pkg.exports)
    ? Object.entries(pkg.exports)
    : undefined;

  if (subpathExports !== undefined && subpathExports.length > 0) {
    if (
      isExtensionPackage &&
      !subpathExports.some(
        ([subpath, target]) => subpath === "." && target === "./index.ts"
      )
    ) {
      errors.push(`${label}: expected root export to be ./index.ts`);
    }

    for (const [subpath, exported] of subpathExports) {
      const target = typeof exported === "string" ? exported : exported.types;

      if (
        (subpath !== "." && !subpath.startsWith("./")) ||
        !target.startsWith("./") ||
        target.includes("..", 2) ||
        !target.endsWith(".ts") ||
        !existsSync(path.join(dir, target)) ||
        (!isBuiltPackage &&
          pkg.files?.some(
            (entry) =>
              target.slice(2) === entry ||
              target.slice(2).startsWith(`${entry}/`)
          ) !== true)
      ) {
        errors.push(
          `${label}: shared export ${subpath} must point to a published TypeScript source file`
        );
      }
    }
  } else if (pkg.exports !== "./index.ts") {
    errors.push(`${label}: expected exports to be ./index.ts`);
  }

  if (pkg.files === undefined || pkg.files.length === 0) {
    errors.push(`${label}: missing files allowlist`);
  } else {
    for (const entry of pkg.files) {
      if (
        !(isBuiltPackage && entry === BUILD_OUTPUT_DIR) &&
        !pathExistsForEntry(dir, entry)
      ) {
        errors.push(`${label}: files entry does not exist: ${entry}`);
      }
    }
  }

  const isExperimentalExtensionPackage = dir.startsWith(
    "pi/extensions/experimental/"
  );

  if (isExtensionPackage) {
    if (pkg.keywords?.includes("pi-package") !== true) {
      errors.push(
        `${label}: extension package must include keyword pi-package`
      );
    }

    if (pkg.pi?.extensions === undefined || pkg.pi.extensions.length === 0) {
      errors.push(`${label}: extension package must declare pi.extensions`);
    } else {
      for (const entry of pkg.pi.extensions) {
        if (!pathExistsForEntry(dir, entry)) {
          errors.push(`${label}: pi.extensions entry does not exist: ${entry}`);
        }
      }
    }

    if (pkg.private !== isExperimentalExtensionPackage) {
      errors.push(
        `${label}: ${isExperimentalExtensionPackage ? "experimental" : "stable"} extension packages must set private: ${isExperimentalExtensionPackage}`
      );
    }

    if (
      isExperimentalExtensionPackage &&
      existsSync(path.join(dir, "README.md")) &&
      !readFileSync(path.join(dir, "README.md"), "utf-8").includes(
        EXPERIMENTAL_README_WARNING
      )
    ) {
      errors.push(
        `${label}: experimental extension README must include ${EXPERIMENTAL_README_WARNING}`
      );
    }
  }

  for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
    if (
      name.startsWith("@clanker-stuff/") &&
      !sharedRuntimePackages.has(name)
    ) {
      errors.push(`${label}: unapproved shared runtime dependency ${name}`);
    }

    if (PI_PROVIDED.has(name)) {
      errors.push(
        `${label}: ${name} belongs in peerDependencies, not dependencies`
      );
    }

    if (version === "workspace:*") {
      errors.push(
        `${label}: use workspace:^ instead of workspace:* for ${name}`
      );
    }
  }

  for (const [name, version] of Object.entries(pkg.peerDependencies ?? {})) {
    if (PI_PROVIDED.has(name) && version !== "*") {
      errors.push(`${label}: ${name} peer dependency should use "*"`);
    }

    if (version === "workspace:*") {
      errors.push(
        `${label}: use workspace:^ instead of workspace:* for ${name}`
      );
    }
  }

  for (const name of importedPiProvidedPackages(dir, pkg.files ?? [])) {
    if (pkg.peerDependencies?.[name] === undefined) {
      errors.push(
        `${label}: imports ${name}; add peerDependencies.${name} = "*"`
      );
    }
  }

  if (pkg.private === true) {
    continue;
  }

  if (pkg.private !== false) {
    errors.push(`${label}: publishable packages must set private: false`);
  }

  if (
    pkg.repository?.type !== "git" ||
    pkg.repository?.url !== REPOSITORY_URL
  ) {
    errors.push(`${label}: expected repository URL ${REPOSITORY_URL}`);
  }

  if (pkg.repository?.directory !== dir) {
    errors.push(`${label}: expected repository.directory ${dir}`);
  }

  if (pkg.bugs?.url !== BUGS_URL) {
    errors.push(`${label}: expected bugs.url ${BUGS_URL}`);
  }

  if (pkg.homepage !== `${HOMEPAGE_PREFIX}${dir}#readme`) {
    errors.push(`${label}: expected homepage ${HOMEPAGE_PREFIX}${dir}#readme`);
  }

  if (pkg.publishConfig?.access !== "public") {
    errors.push(`${label}: expected publishConfig.access to be public`);
  }
}

if (errors.length > 0) {
  console.error(
    `Package readiness check failed with ${errors.length} issue${errors.length === 1 ? "" : "s"}:`
  );

  for (const error of errors) {
    console.error(`- ${error}`);
  }

  process.exit(1);
}

console.log("Package readiness check passed.");
