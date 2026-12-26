import type { ContainerHandle } from "./env";

/** Send a request to the container and start it if needed. All its traffic goes to `egress`. */
export async function forwardToResolver(
  container: ContainerHandle,
  request: Request,
  egress: unknown,
) {
  if (!container.running) {
    // The interception lasts until the container stops. It has to be in place before the start,
    // so that the CA file of the image's SSL_CERT_FILE exists.
    await container.interceptAllOutboundHttp(egress);
    await container.interceptOutboundHttps("*", egress);
    // Another request can start the container in the meantime.
    if (!container.running) container.start({ enableInternet: false });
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
