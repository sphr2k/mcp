# Gmail Desired Rules MCP Worker

The four tools are generated from the [App Engine OpenAPI spec](../../services/gmail-desired-rules/openapi.yaml).
Run `bun workers/gmail-desired-rules/generate.ts` from the repository root
after a contract change. The Worker uses Access service authentication and
forwards to the configured App Engine origin. The
[service](../../services/gmail-desired-rules/README.md) owns the rules, previews,
publication and Google API credentials.
