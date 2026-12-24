// Install, type-check and test every Worker. sphr2k/ci builds them.
import { $, Glob } from "bun";

for (const file of [...new Glob("workers/*/package.json").scanSync()].sort()) {
  const directory = file.replace("/package.json", "");
  const { scripts = {} } = await Bun.file(file).json();
  console.log(`== ${directory}`);
  await $`bun install --frozen-lockfile`.cwd(directory);
  for (const step of ["typecheck", "test"])
    if (scripts[step]) await $`bun run ${step}`.cwd(directory);
}
