---
name: architecture
description: "Principles for modular, acyclic architecture, code-vs-prompt boundaries, and structural smells. Use when designing a feature or refactor, deciding where code or state belongs, wiring modules or layers, or reviewing a change's structure. Not for language- or framework-specific idioms."
---

# Architecture

Keep the system made of small, general, acyclic modules that compose cleanly. Inspect the codebase for its current folders and boundaries rather than assuming a fixed layout. Repository-specific invariants and deliberate exceptions in `AGENTS.md` take precedence.

## Acyclic layers and dependency direction

Separate concerns into clear layers from low-level I/O and isolated primitives up through standalone capabilities, session or domain orchestration, and thin external surfaces (UI, HTTP, chat, webhooks).

- **Dependencies point strictly downward:** Lower layers know nothing about higher layers or specific product flows. Never import upward, never introduce a cycle between modules, and never paper over a cycle with a mutable late-bound link box or service locator.
- **Thin surfaces:** Route handlers, event listeners, and UI adapters map external inputs and outputs onto domain handlers. Keep domain rules below the surface layer.
- **Orchestration sits on top:** Multi-step workflows or product-specific coordination compose lower primitives from above—never underneath shared capabilities.

## Code vs agent instructions

Put **hard boundaries** in code: secrets isolation, permissions, durable persistence, and data integrity.

When the system drives an agent, put **judgement, guidance, and multi-step phases** in that agent's own instructions and skills instead of encoding narrow process rules as rigid state machines. Do not hardcode phases, prompt gates, or fallback branches in code just to make an agent's behavior strictly deterministic or exhaustively testable—a workflow should guide an agent through simple composable phases, not lock it into a bespoke engine.

## General primitives over narrow rules

Build core modules around general, composable primitives rather than baking narrow use-case rules, fallbacks, or hardcoded conventions into lower layers.

- **Extend the existing path for a second variant:** When a change adds another instance of something the system already has, such as the same kind of credential, setting or record for another owner, scope or provider, route it through the existing path with a parameter for what differs instead of building a parallel one beside it. Two paths that differ only in whose data they read are one path with an owner argument.
- **One capability per module:** Reject god modules and grab-bag dependency objects that bundle unrelated concerns together. When a module or function pulls in many unrelated dependencies, split its responsibilities or move the wiring to the composition root.
- **No special handling for unlikely corner cases:** When a clean, simple design has a harmless outcome on a rare race or edge case, accept that outcome. Do not add branches, extra state, fallbacks, comments, or tests to guard against it unless the failure breaches a hard boundary (security, permissions, durability, data integrity, or an invariant in `AGENTS.md`).
- **Delete instead of wrapping:** Keep no compatibility shims, dead hooks left "for later", or fallback branches "just in case". Every wrapper around a third-party library or SDK must earn its indirection over calling it directly.

## Structural standards

- **Explicit state models:** Prefer discriminated/tagged unions over empty-string sentinels, ambiguous nullable combinations, or parallel booleans that must stay in sync.
- **Separate typed storage for distinct domain entities:** Keep distinct domain concepts in their own typed schemas or tables so storage enforces their invariants (simple key-value settings or flags are fine). Share pure helper functions rather than collapsing unrelated entities into one generic table. The same entity held by different owners is not two entities.
- **One owner and one cache per fact:** Avoid mirroring state owned by another store or external system in a second table or in-memory map that can drift. Keep one cache per external lookup instead of layers that each maintain their own.
- **Event-driven waits over polling loops:** Wait on change events or completion signals (checking stored state after subscribing so wakes are never missed) instead of polling storage on a timer to wait for an in-flight operation to settle. Durable queue workers that poll for crash recovery are a legitimate exception.
- **One execution model to the boundary:** Keep domain logic in one execution model all the way to true foreign boundaries (Promise-only external libraries, SDK callbacks, framework entry points). Avoid round-trips between execution models within our own code, such as Effect to Promise and back, which lose typed errors and obscure control flow.
