import { z } from "zod";
import { buildKeySchema, buildOriginSchema, ociDigestSchema } from "./worker-build-origin";

const marker = "mcp-gateway-frozen-build-v1 ";
const schema = z.strictObject({
  worker: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  sourceRevision: buildOriginSchema.shape.sourceRevision,
  manifestDigest: ociDigestSchema,
  buildKey: buildKeySchema,
  cacheScope: z.string().min(1),
});
export type WorkerCacheEvidence = z.infer<typeof schema>;

export function readWorkerCacheEvidence(comment: unknown) {
  if (comment === undefined) return undefined;
  if (typeof comment !== "string") throw new Error("Invalid Worker SPDX comment");
  const markers = comment.split("\n").filter((line) => line.startsWith(marker));
  if (!markers.length) return undefined;
  if (markers.length !== 1) throw new Error("Duplicate Worker SPDX build cache evidence");
  return schema.parse(JSON.parse(markers[0].slice(marker.length)));
}

export function workerCacheComment(comment: unknown, evidence: WorkerCacheEvidence) {
  if (readWorkerCacheEvidence(comment))
    throw new Error("SPDX already contains Worker build cache evidence");
  return (
    (comment === undefined ? "" : comment + "\n") + marker + JSON.stringify(schema.parse(evidence))
  );
}
