// The root type check imports workers/dhl/src/gateway.ts, whose generated index.ts
// uses this Cloudflare type. Workers type-check against @cloudflare/workers-types in
// their own packages; this minimal stand-in keeps the root check free of that dependency.
declare type ExportedHandler<Env = unknown> = {
  fetch?(request: Request, env: Env, ctx: unknown): Response | Promise<Response>;
};
