<!--VITE PLUS START-->

# Using Vite+, the Unified Toolchain for the Web

This project is using Vite+, a unified toolchain built on top of Vite, Rolldown, Vitest, tsdown, Oxlint, Oxfmt, and Vite Task. Vite+ wraps runtime management, package management, and frontend tooling in a single global CLI called `vp`. Vite+ is distinct from Vite, and it invokes Vite through `vp dev` and `vp build`. Run `vp help` to print a list of commands and `vp <command> --help` for information about a specific command.

Docs are local at `node_modules/vite-plus/docs` or online at https://viteplus.dev/guide/.

## Built-in Commands vs Scripts

`vp <name>` runs a built-in command. `vp run <name>` runs a `package.json` script or a `vite.config.ts` task. Scripts cannot overwrite built-ins, so `vp dev` and `vp run dev` may do different things. Check `package.json` and `vite.config.ts` first, and run `vp run <name>` when the project defines a script or task with that name.

## Imports

Import `defineConfig` from `vite-plus` in `vite.config.ts`. Import test APIs (`describe`, `it`/`test`, `expect`, `vi`, hooks) from `vite-plus/test`, not from `vitest` or `@jest/globals`. A single `vite-plus` install provides them; `vp test` resolves its bundled Vitest 5 even if `vitest` is not in `package.json`, so run `tsc` and `vp lint` to catch leftover `vitest` imports that npm hoisting masks.

- Keep test configuration in the `test` block of `vite.config.ts` and remove `vitest.config.*` — Vitest loads `vitest.config.*` before `vite.config.ts` and ignores `test` settings in `vite.config.ts` while it exists.
- Custom matchers (`expect.extend`): declare methods directly on `interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown>` inside `declare module 'vite-plus/test'` with `import 'vite-plus/test'`. Keeping `declare module 'vitest'` requires a direct `vitest` dependency pinned to Vite+'s exact bundled version. Return `R` for synchronous matchers and `Promise<void>` for asynchronous matchers. Avoid legacy `Assertion<T>` declarations that return the received type, `unknown` or `any`. Keep generic defaults identical or `tsc` reports `TS2428`.
- Register jest-dom matchers with `import '@testing-library/jest-dom/vitest'` in a file listed in `test.setupFiles` or in each test file that uses them. The root entry targets Jest. For type checking, include the TypeScript setup file in `tsconfig.json` or add `@testing-library/jest-dom/vitest` to `compilerOptions.types`. The `types` entry loads declarations only. With jest-dom `<8` or `TS2428`/`TS2320` in `node_modules` `.d.ts` files, set `skipLibCheck: true` and verify matcher types in `.ts` files with `@ts-expect-error` probes. For global test types without a direct `vitest` dependency, use `"vite-plus/test/globals"` in `tsconfig.json` `types` instead of `"vitest/globals"`.
- Migrating from Jest? Follow `node_modules/vite-plus/docs/guide/migrate-jest.md`: `vp migrate` does not convert Jest tests or config. Move `jest.config.*` into `test` in `vite.config.ts` (merge `setupFiles` + `setupFilesAfterEnv` into `test.setupFiles`), convert `jest.*` to `vi` from `vite-plus/test`, rewrite `moduleNameMapper` aliases/extension regexes (anchor with `^.*` and absolute paths), remove `'jest'` from `tsconfig` `types`, and uninstall `jest`, `ts-jest`/`babel-jest`, `@types/jest`, and `jest-environment-*`.

## Running Scripts

Run TypeScript and JavaScript files with `vpx <file>`, for example `vpx ./scripts/seed.ts --dry-run`. It handles enums, decorators, JSX, and tsconfig `paths`, so do not add `tsx` or `ts-node` to run scripts. `vpx --watch <file>` reruns the file when a file it uses changes, in place of `tsx watch`. `vp node <file>` runs plain Node.js.

## Tool Versions

Run `vp toolchain` to show versions and relationships in the active Vite+
release. Add a tool name to select part of the graph. For example, run
`vp toolchain vite`. Use `--global` to ignore the local `vite-plus` package. Use
`vp why <package>` to show the package-manager dependency graph.

## Review Checklist

- [ ] Run `vp install` after pulling remote changes and before getting started.
- [ ] Run `vp check` and `vp test` to format, lint, type check and test changes.
- [ ] Check if there are `vite.config.ts` tasks or `package.json` scripts necessary for validation, run via `vp run <script>`.
- [ ] If setup, runtime, or package-manager behavior looks wrong, run `vp env doctor` and include its output when asking for help.

<!--VITE PLUS END-->

# AGENTS

You are the owner and long-term maintainer of this codebase, and its design is up to you.

This repository contains agent tooling for Pi, Claude Code, and Codex. Pi extensions live under `pi/extensions/`, with unstable ones under `pi/extensions/experimental/`; host plugins live under `claude/plugins/` and `codex/plugins/`. Reusable skills live under `skills/`; follow `skills/AGENTS.md` and the installation guidance in `skills/README.md`. Repository-local workflows live under `.agents/skills/`. Use `AGENTS.md` for instructions; do not create `CLAUDE.md` aliases.

## General instructions

- When creating or editing any `README.md`, read and follow `docs/readme-style.md` first.
- When creating or restructuring an extension package, follow the layout in `docs/extension-structure.md`.
- When choosing or changing any terminal color, follow `docs/color.md` and take tones from `@clanker-stuff/pi-tones`.
- Keep tests in the smallest layer that proves the behavior: unit by default, integration only for real `AgentSession` behavior, smoke only for discovery, runtime wiring and high-level verification when needed.
- Keep tool `parameters` closed and current. Pi renders stored tool calls but never re-executes them, so do not add `prepareArguments(args)` migrations or deprecated compatibility fields for retired argument shapes; renderers must tolerate stored calls that no longer match the schema.
- A tool that sets `constrainedSampling` publishes a structural schema: build it with `structuralSchema()` from `@clanker-stuff/pi-tool-schema` and check value limits against the constrained schema inside `execute`. Provider strict subsets reject some value constraints, and `strict: "prefer"` otherwise falls back silently.
- For any custom tool that mutates files, use `withFileMutationQueue()` around the full read/modify/write critical section, keyed by the resolved absolute target path, so it participates in pi's per-file mutation queue.
- Session state is Pi-owned. `pi.appendEntry()` records the entry before it returns and throws on failure, so do not queue, re-read, or verify it. `pi.sendMessage()` and `pi.sendUserMessage()` only hand a message to Pi: Pi may record it later, while the agent runs or a turn starts, and reports failures itself. Do not treat the call as proof the message landed; when state must follow delivery, read the transcript at a turn boundary.
- Sanitize text from sessions, providers, or history with the helpers in `@clanker-stuff/pi-tool-rendering/text` where it is rendered, not only where it is collected.
- Never suggest "upstreaming a change to pi itself". If we can't do something in an extension today, we can't do it today.

## Test value

- Test meaningful supported contracts. Consider existing protection and failure diagnosis before adding coverage; source-file symmetry and test counts are not reasons to add tests.
- Assertions should distinguish correct behavior from a plausible regression. Avoid expectations, mocks, or downstream behavior that would conceal the defect the test claims to detect.
- Prefer behavioral contracts over incidental implementation details. Narrow dependency-compatibility checks are worthwhile when they protect a concrete assumption our code relies on.
- Consolidate tests only when meaningful cases, assertion strength, and failure diagnosis remain clear. Overlap alone does not establish redundancy; fewer tests or lines are not the objective.

## Linting and formatting

`vp check` lints, formats and type-checks; `vp check --fix` applies fixes. Oxlint runs [`@clanker-stuff/oxlint-config`](packages/oxlint-config/README.md), the maintainer's shared preset of Ultracite, `@effect/tsgo` and their exceptions, and `oxlint.config.ts` adds this repository's file-scoped overrides, whose reasons are listed in [docs/lint-policy.md](docs/lint-policy.md#repository-overrides). Fix the code rather than add a lint exception. Do not add inline `oxlint-disable` comments; the ones that predate Ultracite stay.

## Lint policy and exceptions

- Follow [docs/lint-policy.md](docs/lint-policy.md). Before adding or retaining any lint exception, strongly consider a cleaner, more correct refactor that removes its cause, even when it breaks owned APIs. Update affected callers and tests directly; do not preserve avoidable debt with compatibility wrappers.
- An exception must name the concrete boundary or invariant and explain why the check or operation remains necessary. Do not silence diagnostics with casts, magic parameter names, one-use predicate wrappers, or primitive schemas that establish no new guarantee.
- Prefer the smallest justified exception. Existing overrides are not permission to add new violations. Preserve real persisted-state, third-party, and runtime safety requirements when considering API breaks.

## Upstream pi reference

When working on pi extensions, sdk, themes or TUI, read the documentation, examples and APIs from Pi's source:

1. Resolve a reusable, read-only source cache of `earendil-works/pi` at `~/.cache/checkouts/github.com/earendil-works/pi`. Partial-clone it if absent and fetch missing tags as needed. Select the tag matching `@earendil-works/pi-coding-agent` in `pnpm-workspace.yaml`; read that ref with `git show` or extract it to a temporary directory. The shared checkout HEAD need not match the selected ref. Never edit or switch the shared checkout.
2. Treat `<pi>/packages/coding-agent` at the selected ref as the documentation root. Read its `README.md` and relevant files under `docs/` and `examples/` completely, following Markdown cross-references. Resolve `docs/...` and `examples/...` there, not relative to this repository.
3. Use these files under `docs/`: extensions (`extensions.md`, plus `examples/extensions/`), themes (`themes.md`), skills (`skills.md`), prompt templates (`prompt-templates.md`), TUI (`tui.md`), keybindings (`keybindings.md`), SDK (`sdk.md`, plus `examples/sdk/`), providers (`custom-provider.md`), models (`models.md`), packages (`packages.md`), and environment variables (`environment-variables.md`). Keep the doc names bare here: a context file that names both the providers and packages docs with their `docs/` prefix trips Anthropic's third-party gate on the claude-bridge provider.
4. Before reimplementing pi functionality, search `<pi>/packages/`, its public exports, and its examples.

## Evaluation comparisons

- Always include all three arms in Pi/Codex comparisons: Pi without Code Mode, Pi with Code Mode, and native Codex. Label them explicitly; never label only one Pi arm as "Pi". Keep historical missing-arm follow-ups clearly separate from interleaved comparisons.

## Native Codex evaluations

- Always resolve the latest published `@openai/codex` release when preparing a new native Codex evaluation series. Record the resolved version and image ID, and freeze them across calibration and measured runs; do not reuse a stale hardcoded CLI version.

## Commands

Most work targets one extension package. Prefer package-scoped validation first, then broaden only when the change is cross-cutting or before final handoff.

Use the package name from the extension's `package.json`, e.g. `@clanker-stuff/ask-question`, and the directory path, e.g. `pi/extensions/ask-question`.

### Single-extension validation

- `vp test --project unit <directory>` — run that extension's unit / contract / TUI tests.
- `vp test --project integration <directory>` — run that extension's integration tests, if any.
- `vp test --project smoke <directory>` — run that extension's smoke tests, if any.
- `vp check <directory>` — check formatting and lint the extension; type checking remains repo-wide.
- `vp fmt <directory>` — format one extension.

### Repo-wide validation

Use these for broad or cross-cutting changes, README policy changes, shared code changes, or final confidence when practical.

- `vp install` — install dependencies with the pinned pnpm version.
- `vp check` / `vp check --fix` — format, lint, and type-check the repository.
- `vp test` — run all unit, integration, and smoke projects; use `--project <name>` to select one.
- `vp run check:readmes` / `vp run check:tests` — run repository README or test-boundary policy checks.
- `vp run ready` — run every static check, policy check, and test. The `check:*` tasks are separate so each caches on the files it reads; `ready` fans them out, then runs the tests.

## Dependencies

- Dependabot keeps the SHA-pinned GitHub Actions and the evals runtime image's digest current, and CI's `pins` job runs pinact to check that every Action is pinned to a SHA its version comment names. npm dependencies are left out of Dependabot on purpose: bump them by hand through the pnpm catalog in `pnpm-workspace.yaml`.
- `scripts/fleet/` watches the whole fleet of gjermundgaraba repositories, not only this one. `vp run fleet:osv` queries OSV for every package version in each repo's lockfiles: both documents of `pnpm-lock.yaml`, plus `uv.lock`, `Cargo.lock` and `go.mod`. It exits 3 when an advisory is not acknowledged in `scripts/fleet/holds.yaml`. A daily Amp schedule runs it and reports new advisories loudly. Acknowledging an advisory never hides it: it is still listed. Each hold names a package, its scope, the reason and when to revisit it. `vp run fleet:drift` builds the weekly drift report from the same holds: release-ours-first blockers, moves grouped by family, every hold, and the OSV findings. `--before <ISO time>` reads the fleet and the registries as they stood then. `vp run fleet:prove` runs it against the morning of 28 Nov 2026 and needs the private repos, so CI skips it; the weekly schedule runs it before posting.
- `pnpm-workspace.yaml` names the `skills.dirs` that pnpm links Ultracite's skill into, because pnpm otherwise auto-detects an agent to link it for.
