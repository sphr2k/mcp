import { mock } from "bun:test";

// Bun has no workerd runtime; the provider only needs the class for `instanceof` checks.
mock.module("cloudflare:workers", () => ({ WorkerEntrypoint: class WorkerEntrypoint {} }));
