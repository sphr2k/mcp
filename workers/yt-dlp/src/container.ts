import type { ContainerHandle, Env } from "./env";

export async function forwardToResolver(
  container: ContainerHandle,
  request: Request,
  { YTDLP_EGRESS_HOST, YTDLP_EGRESS_CERT }: Env = {},
) {
  if (!container.running) {
    const env =
      YTDLP_EGRESS_HOST && YTDLP_EGRESS_CERT ? { YTDLP_EGRESS_HOST, YTDLP_EGRESS_CERT } : undefined;
    container.start({ enableInternet: true, ...(env && { env }) });
  }
  const port = container.getTcpPort(8080);
  // A running instance can still be starting Python. Only retry the health probe.
  for (let attempt = 0; attempt < 20; attempt++) {
    const probe = await port.fetch("http://container/health").catch(() => null);
    if (probe) {
      await probe.body?.cancel();
      if (probe.ok) return port.fetch(request);
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(100 * 2 ** attempt, 1000)));
  }
  return Response.json({ error: "container_not_ready" }, { status: 503 });
}
