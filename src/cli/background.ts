import { prepareSource } from "./source";
import { prepareBuild } from "./reconcile";
import { scanGitRepository } from "./discovery";
import type { WorkerServer } from "./config";

type Task =
  | { type: "scan"; url: string; model?: string; options?: Parameters<typeof scanGitRepository>[2] }
  | { type: "verify"; server: WorkerServer; baseDir: string };

try {
  const task: Task = JSON.parse(await Bun.stdin.text());
  if (task.type === "scan") {
    console.log(JSON.stringify({ value: scanGitRepository(task.url, task.model, task.options) }));
  } else if (task.type === "verify") {
    const source = prepareSource(task.server, task.baseDir);
    try {
      prepareBuild(task.server, source);
      console.log(JSON.stringify({ value: null }));
    } finally {
      source.cleanup();
    }
  } else {
    throw new Error("Unknown background task");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
