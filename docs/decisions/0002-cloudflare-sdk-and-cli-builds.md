# ADR 0002: Standard Worker builds

Status: accepted (2026-11-15), revised 2026-12-24.

## Decision

Every Worker is a directory with a `cloudflare.config.ts`, a `package.json` and
its own lockfile. `cf build` compiles it. The shared `worker.yml` of `sphr2k/ci`
finds the Workers, builds them and publishes one version for all of them. This
repository has no build or packaging scripts of its own.

Wrangler is the bundler, also for Python and container Workers. `skills` uses the
Vite plugin because it loads its Markdown files with `import.meta.glob`.

The configuration describes code only. `sphr2k/cloud` owns bindings, secrets,
routes, cron triggers and the deployment.

## Consequences

- A new Worker needs its directory here and an entry in the deployment.
- The former build manifest, its command-line tool and the reconciler are gone.
- Python versions and compatibility flags of a Python Worker are also in a
  `wrangler.jsonc`, because `pywrangler sync` reads nothing else.
