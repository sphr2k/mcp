# FaserF upstream dependencies

The five FaserF repositories are Git submodules under upstreams, with exact
commits pinned by Gitlinks in this repository. No FaserF source is vendored in
this repository. Upstream MIT licenses are available inside each submodule.

Run bun run sync:offers-upstreams to initialize the Git submodules, check their
recorded revisions and stage original Python modules into the ignored src/vendor
directory for Pyodide packaging and local development.

The local OpenTofu plan syncs the pinned upstreams and prepares Cloudflare
Build Output before the saved plan can publish the Worker.
This staging does not alter the original upstream files and never enters Git.

Pinned commits (2026-12-12, each upstream's default-branch head):

| Submodule        | Commit    |
| ---------------- | --------- |
| ha-aldi          | `f651218` |
| ha-edeka         | `e8e0817` |
| ha-grocery-deals | `a343be7` |
| ha-lidl          | `c2dfe12` |
| ha-rewe          | `6d4b5da` |

To update an upstream, checkout a reviewed FaserF commit in its submodule,
stage the Gitlink with git add, and repeat the sync/build. Any divergence from
the staged Gitlink fails closed. Review the upstream diff for new hosts, HTTP
methods, credentials in request bodies, dependencies and new sibling modules:
the sync stages only the files listed in scripts/sync-python-upstreams.ts, and
the transport shims refuse hosts and methods they do not allow.

Local compatibility adapters live in src/compat and are the only Python
changes maintained here. Not all five upstreams are compatible yet.

The source repos are not reliable installable PyPI dependencies: several
lack a Python project distribution, while others declare a Python interpreter
version not supported by this Worker. Git submodules preserve their original
layout and pinned Git revisions; the build stage selects the needed modules.
