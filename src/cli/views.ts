import { writeStatusView, type Runtime, type StatusView } from "@sphr2k/clackcli";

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
