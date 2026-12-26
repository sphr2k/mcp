export interface ContainerHandle {
  readonly running: boolean;
  start(options?: { enableInternet?: boolean; env?: Record<string, string> }): void;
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
  /** Presents the client certificate of the egress proxy for requests of the Workers themselves. */
  EGRESS?: { fetch(input: string, init?: RequestInit): Promise<Response> };
  /** mTLS egress proxy; the certificate for the container is a base64 PEM bundle (cert and key). */
  YTDLP_EGRESS_HOST?: string;
  YTDLP_EGRESS_CERT?: string;
  YTDLP_CONTAINER?: DurableObjectNamespace;
}
