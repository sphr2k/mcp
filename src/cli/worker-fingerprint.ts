import { createHash } from "node:crypto";
import type { BuildTarget } from "./config";

/** The same source/config digest must be used by both gateway apply and Cloudflare Builds. */
export function workerFingerprint(sourceFingerprint: string, server: BuildTarget): string {
  return createHash("sha256")
    .update(sourceFingerprint)
    .update(
      JSON.stringify({
        worker: server.worker,
        adapter: "adapter" in server ? server.adapter : undefined,
      }),
    )
    .digest("hex");
}
