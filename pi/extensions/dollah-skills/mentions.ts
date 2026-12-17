import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  collectSkillProviders,
  isSkillName,
  mentionedSkills,
  mentionQuery,
  skillBlock,
} from "@clanker-stuff/pi-skill-providers";
import type {
  LoadedSkill,
  ProvidedSkill,
  SkillReference,
} from "@clanker-stuff/pi-skill-providers";
import { errorMessage } from "@clanker-stuff/pi-tool-rendering/text";
import type {
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  InputEventResult,
} from "@earendil-works/pi-coding-agent";
import { stripFrontmatter } from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";

import { installSkillMentionEditor } from "./editor.js";

const SKILL_COMMAND_PREFIX = "skill:";

interface LoadableSkill extends SkillReference {
  description: string | undefined;
  load: (ctx: ExtensionContext) => Promise<ProvidedSkill | { error: string }>;
}

const readSkill = async (filePath: string): Promise<ProvidedSkill> => {
  const body = stripFrontmatter(await readFile(filePath, "utf-8")).trim();

  return {
    content: `References are relative to ${path.dirname(filePath)}.\n\n${body}`,
    location: filePath,
  };
};

export const createSkillMentions = (pi: ExtensionAPI) => {
  const providers = collectSkillProviders(pi.events);

  const getSkills = (): LoadableSkill[] => {
    const local = pi.getCommands().flatMap((command): LoadableSkill[] => {
      const name = command.name.slice(SKILL_COMMAND_PREFIX.length);

      if (command.source !== "skill" || !isSkillName(name)) {
        return [];
      }

      const filePath = command.sourceInfo.path;

      return [
        {
          description: command.description,
          location: filePath,
          load: async () => await readSkill(filePath),
          name,
        },
      ];
    });

    const localNames = new Set(local.map((skill) => skill.name));

    const provided = [...providers.values()].flatMap((provider) =>
      provider
        .skills()
        .filter(
          (skill) => isSkillName(skill.name) && !localNames.has(skill.name)
        )
        .map((skill) => ({
          description: skill.description,
          load: async (ctx: ExtensionContext) =>
            await provider.load(skill.name, ctx),
          name: skill.name,
        }))
    );

    const byName = Map.groupBy(provided, (skill) => skill.name);

    return [
      ...local,
      ...provided.filter((skill) => byName.get(skill.name)?.length === 1),
    ];
  };

  const invokesCommand = (text: string): boolean => {
    if (!text.startsWith("/")) {
      return false;
    }

    const [name] = text.slice(1).split(/\s/u, 1);

    return pi.getCommands().some((command) => command.name === name);
  };

  const install = (ctx: ExtensionContext): void => {
    installSkillMentionEditor(ctx, getSkills);

    ctx.ui.addAutocompleteProvider((current) => ({
      applyCompletion: current.applyCompletion.bind(current),
      async getSuggestions(lines, cursorLine, cursorCol, options) {
        const currentLine = lines[cursorLine] ?? "";
        const beforeCursor = currentLine.slice(0, cursorCol);
        const query = mentionQuery(beforeCursor);

        if (query === undefined) {
          return await current.getSuggestions(
            lines,
            cursorLine,
            cursorCol,
            options
          );
        }

        const items = fuzzyFilter(
          getSkills(),
          query,
          (skill) => skill.name
        ).map((skill) => {
          const value = `$${skill.name}`;

          return {
            label: value,
            value,
            ...(skill.description !== undefined && skill.description !== ""
              ? { description: skill.description }
              : {}),
          };
        });

        return items.length > 0 ? { items, prefix: `$${query}` } : null;
      },
      ...(current.shouldTriggerFileCompletion
        ? {
            shouldTriggerFileCompletion:
              current.shouldTriggerFileCompletion.bind(current),
          }
        : {}),
      triggerCharacters: ["$"],
    }));
  };

  const loadMentionedSkills = async (
    text: string,
    ctx: ExtensionContext
  ): Promise<LoadedSkill[]> => {
    const skills = getSkills();
    const names = mentionedSkills(text, skills);

    const loaded: LoadedSkill[] = [];

    for (const skill of skills.filter((candidate) =>
      names.has(candidate.name)
    )) {
      const result = await skill.load(ctx).catch((error: unknown) => ({
        error: errorMessage(error),
      }));

      if ("error" in result) {
        ctx.ui.notify(
          `Failed to load skill ${skill.name}: ${result.error}`,
          "warning"
        );
      } else {
        loaded.push({ ...result, name: skill.name });
      }
    }

    return loaded;
  };

  const expand = async (
    event: InputEvent,
    ctx: ExtensionContext
  ): Promise<InputEventResult | undefined> => {
    if (event.source === "extension" || invokesCommand(event.text)) {
      return;
    }

    const loaded = await loadMentionedSkills(event.text, ctx);

    if (loaded.length === 0) {
      return;
    }

    return {
      action: "transform",
      text: `${skillBlock(loaded)}\n\n${event.text}`,
    };
  };

  return { expand, install };
};
