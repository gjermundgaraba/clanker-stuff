import { readFileSync } from "node:fs";
import path from "node:path";

import { Type } from "typebox";
import type { Static } from "typebox";
import { Value } from "typebox/value";
import { parse } from "yaml";

export const HOLDS_FILE = path.join(import.meta.dirname, "holds.yaml");

const HoldSchema = Type.Object(
  {
    advisories: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    package: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1 }),
    revisit: Type.String({ minLength: 1 }),
    scope: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    versions: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false }
);

const HoldsSchema = Type.Object(
  { holds: Type.Array(HoldSchema) },
  { additionalProperties: false }
);

export type Hold = Static<typeof HoldSchema>;

export const parseHolds = (text: string): readonly Hold[] =>
  Value.Parse(HoldsSchema, parse(text)).holds;

export const loadHolds = (file = HOLDS_FILE) =>
  parseHolds(readFileSync(file, "utf-8"));

export const inScope = (hold: Hold, repo: string, file: string) =>
  hold.scope.some(
    (entry) => entry === "*" || entry === repo || entry === `${repo}:${file}`
  );
