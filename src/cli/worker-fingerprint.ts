import { createHash } from "node:crypto";
import type { WorkerServer } from "./config";

/** The same source/config digest must be used by both gateway apply and Cloudflare Builds. */
export function workerFingerprint(sourceFingerprint: string, server: WorkerServer): string {
  return createHash("sha256")
    .update(sourceFingerprint)
    .update(JSON.stringify({ worker: server.worker, adapter: server.adapter }))
    .digest("hex");
}
