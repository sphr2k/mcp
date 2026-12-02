import { parse } from "yaml";
import { z } from "zod";

export const skillName = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64);

const frontmatter = z.object({
  name: skillName,
  description: z.string().trim().min(1),
});

export function createCatalog(files: Readonly<Record<string, string>>) {
  const skills = new Map(
    Object.keys(files)
      .sort()
      .filter((path) => /^\.\.\/skills\/[^/]+\/SKILL\.md$/.test(path))
      .map((path) => {
        const name = path.split("/")[2]!;
        const text = files[path]!;
        const header = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];
        const metadata = frontmatter.parse(parse(header ?? "", { maxAliasCount: 0 }));
        if (metadata.name !== name)
          throw new Error(`Skill frontmatter name differs from directory: ${name}`);
        const referenceRoot = `../skills/${name}/`;
        const references = new Map(
          Object.entries(files)
            .filter(([file]) => file.startsWith(referenceRoot + "references/"))
            .map(([file, markdown]) => [file.slice(referenceRoot.length), markdown]),
        );
        return [name, { metadata, text, references }] as const;
      }),
  );

  return {
    list(query: string) {
      const term = query.trim().toLowerCase();
      return [...skills.values()]
        .map(({ metadata }) => metadata)
        .filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(term));
    },
    get(name: string, reference?: string) {
      const skill = skills.get(name);
      if (!skill) return undefined;
      const markdown = reference === undefined ? skill.text : skill.references.get(reference);
      if (markdown === undefined) return undefined;
      return {
        ...skill.metadata,
        path: reference ?? "SKILL.md",
        markdown,
        references: [...skill.references.keys()].sort(),
      };
    },
  };
}
