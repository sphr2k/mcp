# FaserF upstream dependencies

The five FaserF repositories are Git submodules under upstreams, with exact
commits pinned by Gitlinks in this repository. No FaserF source is vendored in
this repository. Upstream MIT licenses are available inside each submodule.

Run bun run sync:offers-upstreams to initialize the Git submodules, check their
recorded revisions and stage original Python modules into the ignored src/vendor
directory for Pyodide packaging and local development.

bun run deploy:offers-python performs the upstream sync automatically before
pywrangler sync, TypeScript-generated Cloudflare Build Output and cf deploy.
This staging does not alter the original upstream files and never enters Git.

To update an upstream, checkout a reviewed FaserF commit in its submodule,
stage the Gitlink with git add, and repeat the sync/build. Any divergence from
the staged Gitlink fails closed.

Local compatibility adapters live in src/compat and are the only Python
changes maintained here. Not all five upstreams are compatible yet.

The source repos are not reliable installable PyPI dependencies: several
lack a Python project distribution, while others declare a Python interpreter
version not supported by this Worker. Git submodules preserve their original
layout and pinned Git revisions; the build stage selects the needed modules.
