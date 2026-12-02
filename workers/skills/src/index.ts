/// <reference types="vite/client" />

import { createSkillsWorker } from "./server";

export default createSkillsWorker(
  import.meta.glob<string>(["../skills/*/SKILL.md", "../skills/*/references/**/*.md"], {
    eager: true,
    query: "?raw",
    import: "default",
  }),
);
