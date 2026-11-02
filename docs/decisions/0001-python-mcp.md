# ADR 0001: Python MCP servers on Cloudflare Workers

Status: deferred, 2026-11-02.

We will not add a Python build, adapter, or deployment pipeline for the
Splitwise MCP server. The prototype worked locally, but automatically adapting
and maintaining arbitrary upstream Python servers would require disproportionate
custom tooling. The gateway continues to support its existing Worker build path
and remote MCP servers. If a Python-only server becomes indispensable, reassess
the available hosting options and current Cloudflare tooling first.

## What was tested

Python Workers run CPython through Pyodide and WebAssembly. The tests below used
local Workers runtimes and simulated upstream services; no Worker was deployed
and no request was sent to a real Splitwise account. Local success is not proof
of production readiness, startup performance, or compatibility with all Python
packages.

The upstream [Splitwise MCP server](https://github.com/trustxai/splitwise-mcp)
was pinned to commit `6727a7ae8aefcd954619e5c87d34724e63422a51`. It uses
`mcp.server.fastmcp` from the MCP Python SDK 1.x, not the separate `fastmcp`
package. Its 33 tools are asynchronous. The tested resolution included MCP
SDK `1.30.0`, HTTPX `0.28.1`, `workers-runtime-sdk` `1.9.5`, uv `0.13.4`,
Pyodide `314.0.7`, and Python `3.14.2`. The exact resolved wheel URLs and hashes
are retained in [the experimental lockfile](../research/python-workers/splitwise-pylock.toml).
It is historical and must be reviewed and regenerated before reuse.

A separate prototype used standalone `fastmcp` **4.1.5** (with
`fastmcp-slim` `4.1.5` and MCP SDK `2.3.0`). It passed MCP
initialization, tool discovery, and 20 concurrent calls in the local runtime.
Another earlier resolution used FastMCP `2.13.3`; the two experiments should
not be confused. In the earlier test `anyio.ClosedResourceError` appeared during
teardown despite successful requests. It did not appear in the limited FastMCP 4
smoke test; that does not establish the root cause or prove every cleanup path.

## Native dependencies and build output

The FastMCP 4 resolution required `watchfiles` `1.3.0`, for which a compatible
wheel was unavailable in the tested resolver. Building its Rust extension from
source with `pyodide-build[resolve]==0.39.3`, Pyodide cross-build environment
`314.0.7`, Emscripten `5.0.3`, and the Rust
`wasm32-unknown-emscripten` target produced a
`cp310-abi3-pyemscripten_2026_0_wasm32` wheel. Supplying that wheel through
`UV_FIND_LINKS` allowed the dependency set to resolve. Calling a source build
inside the Pyodide interpreter failed because it cannot spawn build processes;
the cross-build must run on the host. Importing `watchfiles` was tested, but
actual filesystem watching was not. A synchronous tool requiring a thread failed
locally with `can't start new thread`; do not assume synchronous tools work.
One experimental wheel had SHA-256
`6bbe2025599c375cca5d9189fd954da627fa87aa9aff2b9e4a6b845fcbdfb162`;
this records that artifact, not a claim that all future builds are reproducible.

The relevant build command was the following, with `BUILD_TMP` set to a newly
created temporary directory and the Rust target installed beforehand:

```sh
uvx --python 3.14 --from 'pyodide-build[resolve]==0.39.3' \
  pyodide build 'watchfiles==1.3.0' \
  --xbuildenv-path "$BUILD_TMP/pyodide" \
  --outdir "$BUILD_TMP/wheels" --no-build-dependencies
```

Set `UV_CACHE_DIR`, `UV_PYTHON_INSTALL_DIR`, `CARGO_HOME`, and `TMPDIR` to
directories under `BUILD_TMP`, then delete that directory when the experiment
ends. Remove the Rust target afterwards only if it was installed for the
experiment. The resulting wheel can be supplied to the resolver through
`UV_FIND_LINKS="$BUILD_TMP/wheels"`; the wheel itself is not retained here.

The Splitwise dependency lock needed no source builds. A local proof installed
its pinned wheels into a Pyodide venv with `uv pip install --only-binary :all:
-r pylock.toml --preview-features pylock`, then copied that venv's
`lib/python3.14/site-packages` into `python_modules`. The upstream source package
was copied into that directory separately. Installing from the locked wheels,
without a Wrangler configuration or `pywrangler sync`, worked in this test.

`cf` delegates to Vite in the current JavaScript Worker workflow, and the
Cloudflare Vite plugin does not support Python Workers. A separate experiment
constructed Cloudflare Build Output with a complete manifest, then ran
`cf deploy --prebuilt --dry-run` using `cf` `1.0.0-beta.26`. The Splitwise output
contained 868 modules with the original pywrangler sync, or 866 with direct uv
installation, approximately 18.5 MiB uncompressed and 5.0 MiB gzipped. The
FastMCP 4 output was approximately 43.0 MiB uncompressed and 10.6 MiB gzipped.
The dry run did not upload code or prove that secrets were provisioned.

The prototype used a root-level Python main module, marked `python` in a
complete manifest. Files beneath `python_modules/` were `data`, except `.js`
and `.mjs` files in `python_modules/workers/`, which were `esm`; `.pyc` files
were omitted. The generated module set was also run directly in Miniflare.
When adapting Miniflare's v4 options to v5, module paths must resolve against
the actual bundle directory: passing relative paths with a different root
caused an opaque runtime startup error. `cf` beta.18 predates the fix for
vendored Python module names in [cloudflare/cf commit 068bde2](https://github.com/cloudflare/cf/commit/068bde282116ab4c185ea8ed2dc2465d6600aee8).
Build Output is beta tooling; revalidate its schema and module semantics before
using this approach again.

## ASGI, credentials, and the Splitwise prototype

The original SDK FastMCP ASGI app answered initialization but failed on a
subsequent request: the local Workers ASGI adapter started and stopped the app
lifespan per request, while that session manager cannot be started twice.
Constructing a fresh stateless FastMCP instance and HTTP app per request avoided
that specific lifecycle conflict. The standalone FastMCP experiment used the
equivalent of `server.http_app(stateless_http=True)` with `workers.asgi.fetch`.
Imports of FastMCP and dependencies were delayed until inside the request because
a dependency requested randomness during the Worker's startup snapshot.

The [recorded Splitwise adapter](../research/python-workers/splitwise-adapter.md)
is a snapshot of the **test prototype**, not a supported generic adapter. The
upstream's tool modules register against a module-level singleton on import;
`register_all(mcp)` does not independently register all tools on a new object.
The prototype resolved functions by their names, registered them with the public
`add_tool` API on a fresh instance, and compared all 33 resulting tool schemas,
annotations, and metadata against the upstream server. It also redirected the
specific upstream settings, client, and error-redaction hooks to a request-local
`ContextVar`, rather than sharing the upstream's cached client or credentials.
That technique depends on this pinned repository's implementation and is not a
general contract for arbitrary Python MCP servers.

With fake Worker bindings and a mocked outbound HTTP service, the local test
verified a missing or invalid gateway Bearer was rejected, the configured fake
Splitwise key reached the mock in the outgoing Authorization header, ten
concurrent health calls succeeded, a write was blocked before any outgoing
request, and a key echoed by the mock in an error was redacted. No real secret
was used. The prototype deliberately forced `SPLITWISE_ALLOW_WRITES` off. Its
secret declarations appeared in build metadata, but the `cf` dry-run printed
`No bindings found`; actual secret provisioning and availability before portal
registration remain unverified.

If this is revisited, explicitly establish a supported adapter and lifecycle,
validate actual upstream functions and dependency compatibility, pin source and
wheel hashes, test authentication, request isolation, outbound calls and error
redaction, validate the real `cf` deployment and secret provisioning, and run
the tests on Linux CI. Avoid automatically declaring repositories compatible
based only on a model's assessment. Cross-build environments used over 2 GiB;
keep caches and temporary files isolated and remove them after the build.

References: [Cloudflare Python Workers](https://developers.cloudflare.com/workers/languages/python/),
[Python package support](https://developers.cloudflare.com/workers/languages/python/packages/),
[Wrangler and Vite support](https://developers.cloudflare.com/workers/local-development/wrangler-vs-vite/),
and [cf prebuilt deployment](https://developers.cloudflare.com/cf/projects/).
