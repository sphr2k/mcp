import type { Google } from "./google";
import { previewTokens } from "./preview";
import { readProject, scriptHash, ttlConfig } from "./project";
import { record, RequestError } from "./rules";
import { requireTtlTelemetry, ttlMetric, withTtlTelemetry } from "./ttl-telemetry";

interface TtlPreview {
  project: string;
  target: string;
  dryRun: boolean;
  expires: number;
}

const scriptApi = "https://script.googleapis.com/v1/processes:listScriptProcesses";
const loggingApi = "https://logging.googleapis.com/v2/entries:list";
type RequestGoogle = (url: string, method?: string, data?: unknown) => Promise<Response>;

export function ttlTools(
  google: Google,
  tokens: ReturnType<typeof previewTokens<TtlPreview>>,
  request: RequestGoogle,
  scriptId: string,
  logProject: string | undefined,
) {
  function replaceConfig(files: Awaited<ReturnType<Google["readScript"]>>, dryRun: boolean) {
    const { code, compiled } = readProject(files);
    if (!dryRun && (!Object.keys(compiled.ttl.labels).length || !compiled.ttl.guard_query)) {
      throw new RequestError(422, "Live TTL requires configured TTL rules and a guard query.");
    }
    const { match, config } = ttlConfig(code);
    const updated = code.replace(
      match,
      () => "var CONFIG = " + JSON.stringify({ ...config, DRY_RUN: dryRun }, null, 2) + ";",
    );
    const source = dryRun ? withTtlTelemetry(updated) : requireTtlTelemetry(updated);
    return files.map((file) => (file.name === "Code" ? { ...file, source } : file));
  }

  return {
    async read() {
      const current = readProject(await google.readScript());
      const { config } = ttlConfig(current.code);
      return {
        dry_run: config.DRY_RUN,
        revision: current.compiled.source.yaml_sha256,
        max_trash_per_run: config.MAX_TRASH_PER_RUN ?? null,
        telemetry: current.code.includes(ttlMetric),
      };
    },
    async preview(input: unknown) {
      if (!record(input) || typeof input.dry_run !== "boolean") {
        throw new RequestError(400, "Provide the desired dry_run setting.");
      }
      const files = await google.readScript();
      const { config } = ttlConfig(readProject(files).code);
      const project = scriptHash(files);
      const target = scriptHash(replaceConfig(files, input.dry_run));
      return {
        before: config.DRY_RUN,
        after: input.dry_run,
        changes: project !== target,
        preview_id: tokens.seal({
          project,
          target,
          dryRun: input.dry_run,
          expires: Date.now() + 30 * 60_000,
        }),
      };
    },
    async publish(id: string) {
      const draft = tokens.open(id);
      const files = await google.readScript();
      const current = scriptHash(files);
      if (current !== draft.target) {
        if (current !== draft.project)
          throw new RequestError(409, "Apps Script changed since the TTL preview.");
        const output = replaceConfig(files, draft.dryRun);
        if (scriptHash(output) !== draft.target)
          throw new RequestError(409, "The TTL preview no longer matches.");
        await google.writeScript(output);
      }
      const readback = await google.readScript();
      if (scriptHash(readback) !== draft.target)
        throw new RequestError(409, "Apps Script TTL readback differs.");
      return {
        publication: "verified",
        dry_run: ttlConfig(readProject(readback).code).config.DRY_RUN,
      };
    },
    async runs(limit: number) {
      const params = new URLSearchParams({
        scriptId,
        pageSize: String(limit),
        "scriptProcessFilter.functionName": "daily",
      });
      const response = (await (await request(scriptApi + "?" + params)).json()) as {
        processes?: Array<{
          functionName: string;
          processType: string;
          processStatus: string;
          startTime: string;
          duration: string;
        }>;
      };
      const runs = (response.processes ?? [])
        .filter(({ functionName }) => functionName === "daily")
        .map(({ processType, processStatus, startTime, duration }) => ({
          type: processType,
          status: processStatus,
          start_time: startTime,
          duration,
        }));
      if (!logProject || !/^(?:[a-z][a-z0-9-]{4,29}|[0-9]{6,20})$/.test(logProject)) {
        return { runs, telemetry_status: "not_configured", counts: [] };
      }
      try {
        const logs = (await (
          await request(loggingApi, "POST", {
            resourceNames: ["projects/" + logProject],
            filter:
              'resource.type="app_script_function" AND resource.labels.function_name="daily" AND jsonPayload.message="' +
              ttlMetric +
              '"',
            orderBy: "timestamp desc",
            pageSize: limit,
          })
        ).json()) as { entries?: Array<{ timestamp: string; jsonPayload?: unknown }> };
        const counts = (logs.entries ?? []).flatMap(({ timestamp, jsonPayload }) => {
          const validCount = (value: unknown) =>
            typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
          if (
            !record(jsonPayload) ||
            jsonPayload.message !== ttlMetric ||
            validCount(jsonPayload.trashed) === null
          )
            return [];
          const byRule = record(jsonPayload.trashedByRule)
            ? Object.fromEntries(
                Object.entries(jsonPayload.trashedByRule).filter(
                  ([name, count]) =>
                    /^(?:_unattributed|[a-z0-9-]+)$/.test(name) && validCount(count) !== null,
                ),
              )
            : {};
          return [
            {
              timestamp,
              revision:
                typeof jsonPayload.revision === "string" &&
                /^[a-f0-9]{64}$/.test(jsonPayload.revision)
                  ? jsonPayload.revision
                  : null,
              dry_run: typeof jsonPayload.dryRun === "boolean" ? jsonPayload.dryRun : null,
              due: validCount(jsonPayload.due),
              skipped: validCount(jsonPayload.skipped),
              trashed: validCount(jsonPayload.trashed),
              partial: jsonPayload.partial === true,
              aborted: jsonPayload.aborted === true,
              trashed_by_rule: byRule,
            },
          ];
        });
        return { runs, telemetry_status: counts.length ? "available" : "no_entries", counts };
      } catch {
        return { runs, telemetry_status: "unavailable", counts: [] };
      }
    },
  };
}
