import type { EgressEnv } from "./youtube/egress";
export interface ContainerHandle {
  readonly running: boolean;
  start(options?: { enableInternet?: boolean }): void;
  getTcpPort(port: number): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export interface Env extends EgressEnv {
  YTDLP_MEDIA_BASE_URL?: string;
  YTDLP_STREAM_SECRET?: string;
  YTDLP_CONTAINER?: DurableObjectNamespace;
}
