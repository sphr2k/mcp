# Companion skills

Add a directory named after the skill, with a `SKILL.md` containing YAML frontmatter.
Set `name` to the directory name and `description` to a short summary of when the
workflow applies. Store optional Markdown references under that directory's
`references/` subdirectory.

The Worker bundles the reviewed Markdown from this directory. A Git change
becomes available after the Worker is deployed. The tools can retrieve these
documents as text. Any follow-on tool calls use the permissions available
in the current MCP client session.
