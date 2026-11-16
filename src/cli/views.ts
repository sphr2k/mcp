import { writeStatusView, type Plan, type Runtime, type StatusView } from "@sphr2k/clackcli";

export function planView(plan: Plan): StatusView {
  return {
    title: "Gateway plan",
    summary: {
      assessment: plan.changes.length ? "warning" : "ok",
      label: plan.changes.length ? plan.summary : "Already up to date",
    },
    sections: [
      ...(plan.changes.length
        ? [
            {
              title: "Changes",
              rows: plan.changes.map((change) => ({
                kind: "activity" as const,
                label: change.description,
                state: "planned",
                facts: [
                  ...(change.before === undefined
                    ? []
                    : [{ label: "before", value: change.before }]),
                  ...(change.after === undefined ? [] : [{ label: "after", value: change.after }]),
                ],
              })),
            },
          ]
        : []),
      ...(plan.risks.length
        ? [
            {
              title: "Risks",
              rows: plan.risks.map((risk) => ({
                kind: "check" as const,
                label: risk.description,
                assessment:
                  risk.level === "high"
                    ? ("critical" as const)
                    : risk.level === "medium"
                      ? ("warning" as const)
                      : ("unknown" as const),
                state: risk.level,
              })),
            },
          ]
        : []),
    ],
  };
}

export function validationView(result: {
  portal: string;
  servers: { id: string; deployment: string; enabled: boolean }[];
}): StatusView {
  return {
    title: "Gateway configuration",
    summary: { assessment: "ok", label: "Configuration valid" },
    sections: [
      { title: "Portal", rows: [{ kind: "fact", label: "Hostname", value: result.portal }] },
      {
        title: "Servers",
        rows: result.servers.map((server) => ({
          kind: "check",
          label: server.id,
          assessment: server.enabled ? "ok" : "unknown",
          state: server.enabled ? "enabled" : "disabled",
          facts: [{ label: "deployment", value: server.deployment }],
        })),
      },
    ],
  };
}

export function resultView(
  title: string,
  value: {
    operations?: number;
    synced?: string[];
    server?: string;
    status?: string;
    tools?: number;
  },
): StatusView {
  if (value.operations === 0)
    return { title, summary: { assessment: "ok", label: "Already up to date" }, sections: [] };
  const rows: StatusView["sections"][number]["rows"] = [];
  if (value.operations !== undefined)
    rows.push({ kind: "fact", label: "Operations", value: String(value.operations) });
  if (value.server !== undefined) rows.push({ kind: "fact", label: "Server", value: value.server });
  if (value.status !== undefined) rows.push({ kind: "fact", label: "Status", value: value.status });
  if (value.tools !== undefined)
    rows.push({ kind: "fact", label: "Tools", value: String(value.tools) });
  for (const server of value.synced ?? [])
    rows.push({ kind: "check", label: server, assessment: "ok", state: "synced" });
  return {
    title,
    summary: { assessment: "ok", label: "Complete" },
    sections: [{ title: "Result", rows }],
  };
}

export function diagnosticView(title: string, detail: string): StatusView {
  return {
    title,
    summary: { assessment: "critical", label: "Failed" },
    issues: [{ kind: "issue", severity: "critical", title: detail }],
    sections: [],
  };
}

export function writeView(
  runtime: Runtime,
  view: StatusView,
  stream: "stdout" | "stderr" = "stdout",
): void {
  writeStatusView(stream === "stdout" ? runtime : { ...runtime, stdout: runtime.stderr }, view);
}
