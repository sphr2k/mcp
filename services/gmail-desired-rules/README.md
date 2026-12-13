# Gmail Desired Rules on App Engine

App Engine owns the private YAML revisions, previews and publication state in
Firestore. The MCP Worker forwards the OpenAPI operations. Gmail applies the
published filters to incoming mail. The Apps Script time trigger continues
to run filter drift detection and TTL in dry-run mode.

The rule compiler, Gmail planner and Apps Script TTL logic originate from
`gmctl` at revision `343d7fd`. The service wraps those TypeScript functions
with a durable publication workflow. Each preview records the proposed YAML
and the exact Apps Script file set. Publication checks the reviewed Gmail
plan and Apps Script baseline again. It backs up current Gmail filters and
labels before the first write, creates new filters before removing managed
ones, and reads back both destinations. Retry a partial publication with the
same preview ID. A pending publication reserves its desired revision while
both destinations converge.

The generated `Code.gs` contains the compiled rules. `RulesYaml.html` stores
the exact UTF-8 source as Base64 with its SHA-256. It is an Apps Script project
file that can be read through `projects.getContent`. Decode its payload to
recover `rules.yaml`. The release payload contains the source YAML, generated
application and manifest. Google uses that project source for the existing
trigger. The Git archive and bundle have been removed from the payload.

## Validate

Run `bun run check:services` from the Gateway root. Regenerate the MCP after a
contract change with `bun workers/gmail-desired-rules/generate.ts`. Synthetic
Worker build configuration lives in the Gateway build manifest.

## Initialize an approved environment

Give the App Engine service account access to the project's Firestore database.
Set `APPS_SCRIPT_ID` and the comma-separated `GMAIL_SELF_ADDRESSES` for the
mailbox owner and aliases used by the TTL reply guard. Provide
`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` and a user
`GOOGLE_OAUTH_REFRESH_TOKEN` through private runtime configuration. The user
grant needs `gmail.settings.basic`, `gmail.labels` and `script.projects` for
publication. Configure the same `GMAILDESIREDRULES_TOKEN` in the App Engine
service and the Worker. Set the Worker's `API_BASE_URL` to the HTTPS service
origin and use the Gateway's Access service authentication.

With Application Default Credentials for the intended Firestore project,
run `node src/import.ts RULES_YAML MANAGED_JSON DEPLOY_JSON` from this service
directory. Import uses gmctl's recorded Apps Script file checksums as the
initial drift baseline. It refuses to overwrite an initialized state. The first
successful publication establishes the verified revisions for both destinations.
