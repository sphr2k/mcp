import type { WorkerServer } from "./config";
import type { Discovery, scanGitRepository } from "./discovery";
import { fileURLToPath } from "node:url";
import type { Readable } from "node:stream";

type Task =
  | { type: "scan"; url: string; model?: string; options?: Parameters<typeof scanGitRepository>[2] }
  | { type: "verify"; server: WorkerServer; baseDir: string };

export async function ignoreInputWhileWorking<T>(
  input: Readable,
  work: () => Promise<T>,
): Promise<T> {
  const discard = () => {};
  input.on("data", discard);
  input.resume();
  try {
    return await work();
  } finally {
    input.pause();
    while (input.read() !== null) {
      /* discard input typed while busy */
    }
    input.off("data", discard);
  }
}

export async function runBackgroundTask<T>(
  task: Task,
  script = fileURLToPath(new URL("./background.ts", import.meta.url)),
): Promise<T> {
  const child = Bun.spawn([process.execPath, script], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  child.stdin.write(JSON.stringify(task));
  child.stdin.end();
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exit !== 0) throw new Error(stderr.trim() || `Background task failed (exit ${exit})`);
  return JSON.parse(stdout).value as T;
}

export function scanInBackground(
  url: string,
  model?: string,
  options?: Parameters<typeof scanGitRepository>[2],
) {
  return runBackgroundTask<{ ref: string; discovery: Discovery }>({
    type: "scan",
    url,
    model,
    options,
  });
}
