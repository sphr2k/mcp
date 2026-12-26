export interface ContainerHandle {
  readonly running: boolean;
  start(options?: { enableInternet?: boolean }): void;
  interceptAllOutboundHttp(egress: unknown): Promise<void>;
  interceptOutboundHttps(host: string, egress: unknown): Promise<void>;
  getTcpPort(port: number): {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
}

export interface Env {
  MEDIA_LINKS?: {
    put(key: string, value: string, options: { expiration: number }): Promise<unknown>;
    get(key: string): Promise<string | null>;
  };
  YTDLP_MEDIA_BASE_URL?: string;
  YTDLP_STREAM_SECRET?: string;
  /** Presents the client certificate of the home egress proxy. */
  EGRESS?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  YTDLP_EGRESS_HOST?: string;
  YTDLP_CONTAINER?: DurableObjectNamespace;
}
