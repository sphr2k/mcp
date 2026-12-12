# MCP Gateway GitHub Issue workflow

Use the owning GitHub Issue as the **single actionable task and acceptance
record**. Gateway-specific work normally belongs in `sphr2k/mcp-gateway`.

Search with `gh issue list`, `gh search issues` or `gh issue view N --comments`
before creating new work. Describe the required outcome, important constraints
and observable acceptance. Use native GitHub subissues/dependencies for real
independent deliverables, not a Wayfinder map, parallel specification or
duplicated implementation checklist.

Use `Refs OWNER/REPO#N` in PRs that still need approved Cloudflare deployment,
secret rotation or live verification. Use `Closes` only when merge completes
all acceptance. Close Issues with concrete evidence and any successor links;
keep external operational gates open.

A disposable, read-only local Issue index is optional only if an actual
search problem is reproduced. GitHub remains authoritative.
