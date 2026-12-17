import { acquireEditorHost } from "@clanker-stuff/editor";
import { skillMentions } from "@clanker-stuff/pi-skill-providers";
import type { SkillReference } from "@clanker-stuff/pi-skill-providers";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const installSkillMentionEditor = (
  ctx: ExtensionContext,
  getSkills: () => SkillReference[]
) => {
  const host = acquireEditorHost(ctx);

  if (!host) {
    return;
  }

  host.contribute("highlight", (text) =>
    skillMentions(text, getSkills()).map(({ start, end }) => ({ start, end }))
  );
};
