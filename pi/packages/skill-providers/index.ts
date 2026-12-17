import type {
  EventBus,
  ExtensionContext,
  ParsedSkillBlock,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

/**
 * Channel on `pi.events` where extensions announce skills that do not live on disk, such as skills
 * MCP servers serve. Announce on every `session_start`; a later announcement with the same `id`
 * replaces the earlier one.
 */
export const SKILL_PROVIDER_CHANNEL = "skill-providers:provider";

export interface MentionableSkill {
  /** The name a `$` mention uses. Must not collide with a skill on disk. */
  name: string;
  description: string;
}

/** The parts of a Pi skill block: its tag attributes and what `/skill:name` writes between the tags. */
export type LoadedSkill = Pick<
  ParsedSkillBlock,
  "content" | "location" | "name"
>;

export type ProvidedSkill = Omit<LoadedSkill, "name">;

export interface SkillProvider {
  id: string;
  /** The skills this provider serves now. */
  skills(): MentionableSkill[];
  /**
   * Load one skill after whatever approval and checks the provider requires, or explain why it
   * cannot be loaded. Content includes any origin or relative-path guidance.
   */
  load(
    name: string,
    ctx: ExtensionContext
  ): Promise<ProvidedSkill | { error: string }>;
}

const NAME_CHAR = String.raw`[A-Za-z0-9_:-]`;
const NAME_END = String.raw`[A-Za-z0-9_-]`;
const NAME = `${NAME_CHAR}*${NAME_END}`;

const SKILL_NAME = new RegExp(`^${NAME}$`, "u");

const ENVIRONMENT_NAME =
  /^(?:PATH|HOME|USER|SHELL|PWD|TMPDIR|TEMP|TMP|LANG|TERM|XDG_CONFIG_HOME)$/iu;

/** A mentionable name excludes common shell variables and trailing prose colons. */
export const isSkillName = (name: string): boolean =>
  SKILL_NAME.test(name) && !ENVIRONMENT_NAME.test(name);

export interface SkillReference {
  name: string;
  location?: string;
}

const MENTION = new RegExp(
  String.raw`\[\$(?<label>${NAME})\]\s*\(|\$${NAME}`,
  "gu"
);

// Why: Pairing once keeps highlighting linear even with many unfinished links.
const closingParentheses = (text: string): Map<number, number> => {
  const openings: number[] = [];
  const pairs = new Map<number, number>();

  for (const match of text.matchAll(/[()]/gu)) {
    if (match[0] === "(") {
      openings.push(match.index);
    } else {
      const opening = openings.pop();

      if (opening !== undefined) {
        pairs.set(opening, match.index);
      }
    }
  }

  return pairs;
};

const mentionTokens = function* (text: string) {
  let pairs: Map<number, number> | undefined;
  let linkEnd = -1;

  for (const match of text.matchAll(MENTION)) {
    if (match.index < linkEnd) {
      continue;
    }

    const label = match.groups?.["label"];

    if (label === undefined) {
      yield { label: match[0].slice(1), start: match.index };
      continue;
    }

    pairs ??= closingParentheses(text);
    const opening = match.index + match[0].length - 1;
    const closing = pairs.get(opening);

    if (closing !== undefined) {
      linkEnd = closing;
      const target = text.slice(opening + 1, closing).trim();
      yield { label, start: match.index + 1, target };
    }
  }
};

/** Resolve linked mentions only against known locations. A link label never selects a skill by itself. */
export const skillMentions = (
  text: string,
  skills: readonly SkillReference[]
): Array<{ name: string; start: number; end: number }> => {
  const names = new Set(skills.map((skill) => skill.name));
  const locations = new Map<string, string>();

  for (const skill of skills) {
    if (skill.location !== undefined) {
      locations.set(skill.location, skill.name);
    }
  }

  const mentions = [];

  for (const { label, start, target } of mentionTokens(text)) {
    const name =
      target === undefined
        ? label
        : locations.get(target.replace(/^skill:\/\//u, ""));

    if (isSkillName(label) && name !== undefined && names.has(name)) {
      mentions.push({ name, start, end: start + label.length + 1 });
    }
  }

  return mentions;
};

export const mentionedSkills = (
  text: string,
  skills: readonly SkillReference[]
): Set<string> =>
  new Set(skillMentions(text, skills).map((mention) => mention.name));

const MENTION_QUERY = new RegExp(
  String.raw`(?:^|[ \t])\$(?<query>${NAME_CHAR}*)$`,
  "u"
);

/** The partial name after a `$` that ends `beforeCursor`, or undefined when no mention is being typed. */
export const mentionQuery = (beforeCursor: string): string | undefined =>
  MENTION_QUERY.exec(beforeCursor)?.groups?.["query"];

const SEPARATOR = ", ";

const attribute = (values: readonly string[]): string =>
  values.join(SEPARATOR).replaceAll('"', "%22");

const encodeListLocation = (location: string): string =>
  location.replaceAll("%", "%25").replaceAll(SEPARATOR, "%2C ");

const decodeListLocation = (location: string): string =>
  location.replaceAll("%2C ", SEPARATOR).replaceAll("%25", "%");

/** Recover dollar mentions from a stored Pi block without depending on the current catalog. */
export const mentionsSkillBlock = (
  text: string,
  block: Pick<ParsedSkillBlock, "name" | "location">
): boolean => {
  const names = block.name.split(SEPARATOR);

  const locations =
    names.length === 1
      ? [block.location]
      : block.location.split(SEPARATOR).map(decodeListLocation);

  const mentioned = mentionedSkills(
    text,
    names.map((name, index) => ({
      name,
      location: locations[index] ?? "",
    }))
  );

  return names.every((name) => mentioned.has(name));
};

/**
 * The block Pi writes for `/skill:name`, which its chat view collapses when it leads a user message.
 * One skill reproduces its block exactly. Several share one block, each under its own heading,
 * because Pi collapses only a single leading block.
 */
export const skillBlock = (skills: readonly LoadedSkill[]): string => {
  const name = attribute(skills.map((skill) => skill.name));
  const locations = skills.map((skill) => skill.location);

  const location = attribute(
    skills.length === 1 ? locations : locations.map(encodeListLocation)
  );

  const sections = skills.map((skill) =>
    skills.length === 1 ? skill.content : `## ${skill.name}\n\n${skill.content}`
  );

  return `<skill name="${name}" location="${location}">\n${sections.join("\n\n")}\n</skill>`;
};

const LoadErrorSchema = Type.Object({ error: Type.String() });

const ProvidedSkillSchema = Type.Object({
  content: Type.String(),
  location: Type.String({ minLength: 1 }),
});

const MentionableSkillsSchema = Type.Array(
  Type.Object({ name: Type.String(), description: Type.String() })
);

const decodeProvidedSkill = (
  result: unknown
): ProvidedSkill | { error: string } => {
  if (Value.Check(LoadErrorSchema, result)) {
    return { error: result.error };
  }

  if (Value.Check(ProvidedSkillSchema, result) && !("error" in result)) {
    return { content: result.content, location: result.location };
  }

  return { error: "the provider returned invalid skill content" };
};

/** Announced providers by id, with load results checked. Announcements that are not providers are ignored. */
export const collectSkillProviders = (
  events: EventBus
): Map<string, SkillProvider> => {
  const providers = new Map<string, SkillProvider>();

  events.on(SKILL_PROVIDER_CHANNEL, (announced) => {
    if (
      typeof announced !== "object" ||
      announced === null ||
      !("id" in announced) ||
      typeof announced.id !== "string" ||
      !("skills" in announced) ||
      typeof announced.skills !== "function" ||
      !("load" in announced) ||
      typeof announced.load !== "function"
    ) {
      return;
    }

    const { id, skills, load } = announced;

    providers.set(id, {
      id,
      skills: () => {
        const listed: unknown = skills.call(announced);

        return Value.Check(MentionableSkillsSchema, listed) ? listed : [];
      },
      load: async (name, ctx) => {
        const loaded: unknown = await load.call(announced, name, ctx);

        return decodeProvidedSkill(loaded);
      },
    });
  });

  return providers;
};
