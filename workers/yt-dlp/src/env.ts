import type { EgressEnv } from "./youtube/egress";
export interface ContainerHandle {
  readonly running: boolean;
  start(options?: { enableInternet?: boolean }): void;
  getTcpPort(port: number): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export interface Env extends EgressEnv {
  MEDIA_LINKS?: {
    put(key: string, value: string, options: { expiration: number }): Promise<unknown>;
    get(key: string): Promise<string | null>;
  };
  YTDLP_MEDIA_BASE_URL?: string;
  YTDLP_STREAM_SECRET?: string;
  YTDLP_CONTAINER?: DurableObjectNamespace;
}
