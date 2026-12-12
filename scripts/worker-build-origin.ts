import { execFileSync } from "node:child_process";
import { z } from "zod";

const revision = z.string().regex(/^[a-f0-9]{40}$/);
export const buildOriginSchema = z.strictObject({
  sourceRevision: revision,
  signer: z
    .strictObject({
      workflow: z.string().regex(/^[\w.-]+\/[\w.-]+\/\.github\/workflows\/[\w.-]+\.ya?ml$/),
      revision,
      runId: z.string().regex(/^[1-9][0-9]*$/),
      runAttempt: z.string().regex(/^[1-9][0-9]*$/),
    })
    .optional(),
});
export type WorkerBuildOrigin = z.infer<typeof buildOriginSchema>;
export const buildOriginFile = ".build-origin.json";
export const buildKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
export const ociDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const stagedWorkerSchema = z.strictObject({
  buildKey: buildKeySchema,
  build: buildOriginSchema,
  reused: z
    .strictObject({ manifestDigest: ociDigestSchema, layerDigest: ociDigestSchema })
    .optional(),
});
export type StagedWorker = z.infer<typeof stagedWorkerSchema>;
export const stagedBuildSchema = z.strictObject({
  sourceRevision: revision,
  cacheScope: z.string().min(1),
  workers: z.record(z.string(), stagedWorkerSchema),
});

export function workerCacheScope(frozen?: true) {
  return `${process.platform}/${process.arch}/bun-${Bun.version}${frozen ? "/frozen-v1" : ""}`;
}

export function workerSourceRevision(root: string) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

/** Capture the actual build invocation before the portable build clears its environment. */
export function workerBuildOrigin(root: string, env: NodeJS.ProcessEnv = process.env) {
  const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  if (status.trim()) return null;
  const sourceRevision = workerSourceRevision(root);
  if (env.GITHUB_ACTIONS !== "true") return buildOriginSchema.parse({ sourceRevision });
  if (sourceRevision !== env.GITHUB_SHA) throw new Error("Worker build SHA differs from checkout");
  const jobRef = env.WORKER_BUILD_JOB_WORKFLOW_REF?.match(/^(.+)@([a-f0-9]{40})$/);
  if (!jobRef || jobRef[2] !== env.WORKER_BUILD_JOB_WORKFLOW_SHA)
    return buildOriginSchema.parse({ sourceRevision });
  const hosted = buildOriginSchema.safeParse({
    sourceRevision,
    signer: {
      workflow: jobRef[1],
      revision: jobRef[2],
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
    },
  });
  return hosted.success ? hosted.data : { sourceRevision };
}
