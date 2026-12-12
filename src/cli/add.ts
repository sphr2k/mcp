import { confirm, intro, isCancel, note, select, text } from "@clack/prompts";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  statSync,
  existsSync,
  cpSync,
  rmSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { resolve, relative, join } from "node:path";
import { generateOpenApiWorker, inspectOpenApiSpec, isSafeApiBaseUrl } from "./openapi";
import { parseDocument, stringify } from "yaml";
import { createInteractiveReporter, UserCancelledError, type Runtime } from "@sphr2k/clackcli";
import { loadConfig, schema } from "./config";
import type { Discovery } from "./discovery";
import { ignoreInputWhileWorking, runBackgroundTask, scanInBackground } from "./background-task";

/**
 * Every Worker shares one compatibility date (scripts/check-versions.ts), so a new
 * Worker inherits it; only an empty configuration starts from today.
 */
export function sharedCompatibilityDate(config: {
  servers: Array<{ deployment: string; worker?: unknown }>;
  workers?: Array<{ worker: { compatibilityDate: string } }>;
}): string {
  const managed = config.servers.flatMap((s) =>
    s.deployment === "managed"
      ? [(s.worker as { compatibilityDate: string }).compatibilityDate]
      : [],
  );
  const standalone = (config.workers ?? []).map((w) => w.worker.compatibilityDate);
  return [...managed, ...standalone][0] ?? new Date().toISOString().slice(0, 10);
}

export function copyGeneratedWorker(source: string, target: string): void {
  mkdirSync(target);
  try {
    for (const name of readdirSync(source)) {
      cpSync(join(source, name), join(target, name), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    }
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) throw new UserCancelledError();
  return value as Exclude<T, symbol>;
}

async function askAuth(io: { input: Runtime["input"]; output: Runtime["stderr"] }) {
  const authType = answer(
    await select({
      message: "Upstream authentication",
      options: [
        { value: "none" as const, label: "None" },
        { value: "bearer" as const, label: "Bearer token from environment" },
        { value: "access-service-token" as const, label: "Cloudflare Access Service Auth" },
      ],
      ...io,
    }),
  );
  const env = (message: string) =>
    text({
      message,
      validate: (value = "") =>
        /^[A-Z_][A-Z0-9_]*$/.test(value) ? undefined : "Use an uppercase environment variable name",
      ...io,
    });
  if (authType === "none") return { type: "none" as const };
  if (authType === "bearer")
    return {
      type: "bearer" as const,
      tokenEnv: answer(await env("Environment variable containing bearer token")),
    };
  const uuid = (value = "") =>
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)
      ? undefined
      : "Enter a valid UUID";
  return {
    type: "access-service-token" as const,
    clientIdEnv: answer(await env("Environment variable for Access Client ID")),
    clientSecretEnv: answer(await env("Environment variable for Access Client Secret")),
    applicationId: answer(await text({ message: "Access application ID", validate: uuid, ...io })),
    serviceTokenId: answer(
      await text({ message: "Access Service Token ID", validate: uuid, ...io }),
    ),
  };
}

export async function addServer(
  runtime: Runtime,
  file: string,
  model?: string,
): Promise<{ id: string; config: string } | undefined> {
  if (!runtime.capabilities.interactive)
    throw new Error("gateway add requires an interactive terminal");
  const output = runtime.stderr;
  const io = { input: runtime.input, output };
  const path = resolve(file);
  const before = readFileSync(path, "utf8");
  const { config, baseDir } = loadConfig(path);
  intro("Add MCP server", { output });
  const kind = answer(
    await select({
      message: "Where does the server run?",
      options: [
        { value: "remote" as const, label: "Existing HTTP endpoint" },
        { value: "existing-worker" as const, label: "Already deployed Cloudflare Worker" },
        { value: "git" as const, label: "Build a Worker from a Git repository" },
        { value: "openapi" as const, label: "Generate a Worker from an OpenAPI specification" },
      ],
      ...io,
    }),
  );
  let scan: { ref: string; discovery: Discovery } | undefined;
  let url = "";
  if (kind === "git") {
    url = answer(
      await text({
        message: "HTTPS Git repository URL",
        validate: (value = "") => {
          try {
            const u = new URL(value);
            if (u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash)
              return;
          } catch {}
          return "Enter an HTTPS URL without credentials, query or fragment";
        },
        ...io,
      }),
    );
    note(
      "Scanning the repository with Codex. The resulting commit and suggestions will be shown before saving.",
      "Repository scan",
      { output },
    );
    const activity = createInteractiveReporter(runtime).start("Scanning repository with Codex");
    try {
      scan = await ignoreInputWhileWorking(runtime.input, () => scanInBackground(url, model));
      activity.complete("Repository scan complete");
    } catch (error) {
      activity.fail("Repository scan failed");
      throw error;
    }
    if (!scan) throw new Error("Repository scan returned no result");
    const answers: Array<{ question: string; answer: string }> = [];
    for (let round = 0; round < 2 && scan.discovery.questions.length; round++) {
      note(
        "Codex needs decisions that cannot be derived from the repository. Do not enter secrets, tokens, or passwords.",
        "Clarifications",
        { output },
      );
      for (const question of scan.discovery.questions) {
        note(question.reason, "Why this matters", { output });
        const response = answer(
          await select({
            message: question.question,
            options: question.options.map((option) => ({ value: option, label: option })),
            ...io,
          }),
        );
        answers.push({ question: question.question, answer: response });
      }
      const retry = createInteractiveReporter(runtime).start(
        "Reassessing repository with your answers",
      );
      try {
        const ref: string = scan.ref;
        scan = await ignoreInputWhileWorking(
          runtime.input,
          (): Promise<{ ref: string; discovery: Discovery }> =>
            scanInBackground(url, model, { ref, answers }),
        );
        retry.complete("Repository reassessed");
      } catch (error) {
        retry.fail("Repository reassessment failed");
        throw error;
      }
    }
    if (scan.discovery.questions.length)
      throw new Error(
        "Codex still has unresolved questions after two clarification rounds; no configuration was written",
      );
    note(
      `Commit: ${scan.ref}\nAdapter: ${scan.discovery.adapter}\nEntrypoint: ${scan.discovery.entrypoint || "not found"}\nSecret names: ${scan.discovery.secrets.join(", ") || "none detected"}\nSettings: ${scan.discovery.settings.map((setting) => setting.name).join(", ") || "none detected"}\n${scan.discovery.notes}`,
      "Codex suggestions",
      { output },
    );
    if (scan.discovery.adapter === "unsupported")
      throw new Error("Codex reports this repository unsupported; no configuration was written");
  }
  const id = answer(
    await text({
      message:
        kind === "git"
          ? "Server ID (used in configuration and Worker name)"
          : "Server ID (used in configuration)",
      validate: (value = "") => {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) || value.length > 32)
          return "Use lowercase letters, numbers and hyphens (up to 32 characters)";
        if (config.servers.some((s) => s.id === value)) return "Server ID already exists";
      },
      ...io,
    }),
  );
  const name =
    kind === "openapi"
      ? id
      : answer(
          await text({
            message: "Display name (shown in the Portal)",
            initialValue: id
              .split("-")
              .map((word) => word[0].toUpperCase() + word.slice(1))
              .join(" "),
            validate: (value = "") => (value.trim() ? undefined : "Name is required"),
            ...io,
          }),
        );
  let generated: ReturnType<typeof generateOpenApiWorker> | undefined;
  let generatedTarget: string | undefined;
  let server: unknown;
  if (kind === "openapi") {
    const spec = answer(
      await text({
        message: "OpenAPI specification (local JSON/YAML file or HTTPS URL)",
        validate: (value = "") => (value.trim() ? undefined : "Specification is required"),
        ...io,
      }),
    );
    generatedTarget = resolve(baseDir, "../workers", id);
    if (existsSync(generatedTarget))
      throw new Error("Worker directory already exists: " + generatedTarget);
    const inspected = await inspectOpenApiSpec(spec.trim());
    let baseUrl: string;
    try {
      if (inspected.servers.length === 1 && !inspected.multipleServers) {
        baseUrl = inspected.servers[0].url;
        note(baseUrl, "API base URL", { output });
      } else {
        const choice = inspected.servers.length
          ? answer(
              await select({
                message: "API base URL",
                options: [
                  ...inspected.servers.map((item) => ({
                    value: item.url,
                    label: item.description ? `${item.description} — ${item.url}` : item.url,
                  })),
                  { value: "custom", label: "Enter an API URL" },
                ],
                ...io,
              }),
            )
          : "custom";
        baseUrl =
          choice === "custom"
            ? answer(
                await text({
                  message: "API base URL (HTTP(S), no credentials, query or fragment)",
                  validate: (value = "") =>
                    isSafeApiBaseUrl(value)
                      ? undefined
                      : "Enter an HTTP(S) URL without credentials, query or fragment",
                  ...io,
                }),
              )
            : choice;
      }
      inspected.verify();
      const activity = createInteractiveReporter(runtime).start("Generating OpenAPI Worker");
      try {
        generated = await ignoreInputWhileWorking(runtime.input, async () =>
          generateOpenApiWorker(id, inspected.input, baseUrl),
        );
        activity.complete("OpenAPI Worker generated");
      } catch (error) {
        activity.fail("OpenAPI generation failed");
        throw error;
      }
    } finally {
      inspected.cleanup();
    }
    note(
      "Review generated source before applying. Do not include credentials in your specification.",
      "Generated Worker",
      { output },
    );
    server = {
      id,
      name,
      deployment: "managed",
      source: { type: "local", path: relative(baseDir, generatedTarget) },
      worker: {
        name: `${id.slice(0, 28).replace(/-+$/, "")}-mcp`,
        entrypoint: "src/gateway.ts",
        compatibilityDate: sharedCompatibilityDate(config),
        compatibilityFlags: ["nodejs_compat"],
        path: "/mcp",
        vars: { API_BASE_URL: baseUrl },
        secrets: Object.fromEntries(generated.secrets.map((s) => [s, { env: s }])),
      },
      adapter: { mode: "native" },
      auth: {
        type: "access-service-token",
        clientIdEnv: "MCP_ACCESS_CLIENT_ID",
        clientSecretEnv: "MCP_ACCESS_CLIENT_SECRET",
      },
      enabled: true,
    };
  }
  if (kind === "remote") {
    const endpoint = answer(
      await text({
        message: "MCP endpoint URL",
        validate: (value = "") => {
          try {
            const u = new URL(value);
            if (u.protocol === "https:" && !u.username && !u.password && !u.hash) return;
          } catch {}
          return "Enter an HTTPS URL without credentials or fragment";
        },
        ...io,
      }),
    );
    const auth = await askAuth(io);
    server = {
      id,
      name,
      deployment: "external",
      transport: "streamable-http",
      url: endpoint,
      auth,
      enabled: true,
    };
  } else if (kind === "existing-worker") {
    note(
      "The Gateway registers this endpoint but does not build, deploy or modify its Worker. For Access Service Auth, configure a dedicated hostname/path-based Access application first.",
      "External deployment",
      { output },
    );
    const workerName = answer(
      await text({
        message: "Deployed Cloudflare Worker script name",
        validate: (value = "") =>
          /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 32
            ? undefined
            : "Use lowercase letters, numbers and hyphens (up to 32 characters)",
        ...io,
      }),
    );
    const endpoint = answer(
      await text({
        message: "MCP HTTPS URL (explicit path)",
        validate: (value = "") => {
          try {
            const u = new URL(value);
            if (
              u.protocol === "https:" &&
              !u.username &&
              !u.password &&
              !u.search &&
              !u.hash &&
              u.pathname !== "/"
            )
              return;
          } catch {}
          return "Enter a path-scoped HTTPS URL without credentials, query or fragment";
        },
        ...io,
      }),
    );
    server = {
      id,
      name,
      deployment: "external",
      worker: { name: workerName },
      url: endpoint,
      auth: await askAuth(io),
      enabled: true,
    };
  } else if (kind === "git") {
    const suggestion = scan!.discovery;
    const entrypoint = suggestion.entrypoint;
    const adapter = suggestion.adapter;
    if (adapter === "unsupported") throw new Error("Unsupported Worker adapter");
    const suggestedSecrets = [
      ...new Set(suggestion.secrets.filter((s) => s !== "MCP_DEPLOY_FINGERPRINT")),
    ];
    const secretNames = answer(
      await text({
        message: "Required Worker secret binding names (comma-separated; optional)",
        initialValue: suggestedSecrets.join(", "),
        validate: (value = "") =>
          value
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .every((s) => /^[A-Z_][A-Z0-9_]*$/.test(s) && s !== "MCP_DEPLOY_FINGERPRINT")
            ? undefined
            : "Use uppercase names; MCP_DEPLOY_FINGERPRINT is managed automatically",
        ...io,
      }),
    );
    const secrets = Object.fromEntries(
      secretNames
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => [s, { env: s }]),
    );
    const vars: Record<string, string> = {};
    for (const setting of suggestion.settings) {
      note(setting.description, setting.name, { output });
      const selected = answer(
        await select({
          message: `Value for ${setting.name}`,
          options: [
            ...setting.options.map((value) => ({ value: `value:${value}`, label: value })),
            { value: "default", label: "Use upstream default" },
            ...(setting.kind === "choice" ? [] : [{ value: "custom", label: "Enter a value" }]),
          ],
          ...io,
        }),
      );
      if (selected === "default") continue;
      if (selected.startsWith("value:")) {
        vars[setting.name] = selected.slice(6);
      } else {
        vars[setting.name] = answer(
          await text({
            message: `Enter a non-secret value for ${setting.name}`,
            validate: (value = "") => {
              if (!value.trim() || value.length > 4096)
                return "Enter a value of up to 4096 characters";
              if (setting.kind === "url") {
                try {
                  const url = new URL(value);
                  if (
                    (url.protocol === "https:" || url.protocol === "http:") &&
                    !url.username &&
                    !url.password
                  )
                    return;
                } catch {}
                return "Enter an HTTP(S) URL without credentials";
              }
            },
            ...io,
          }),
        );
      }
    }
    server = {
      id,
      name,
      deployment: "managed",
      source: { type: "git", url, ref: scan!.ref, path: "." },
      worker: {
        name: `${id.slice(0, 28).replace(/-+$/, "")}-mcp`,
        entrypoint,
        compatibilityDate: sharedCompatibilityDate(config),
        compatibilityFlags: ["nodejs_compat"],
        path: "/mcp",
        secrets,
        ...(Object.keys(vars).length ? { vars } : {}),
      },
      adapter: { mode: adapter, ...(model ? { model } : {}) },
      auth: {
        type: "access-service-token",
        clientIdEnv: "MCP_ACCESS_CLIENT_ID",
        clientSecretEnv: "MCP_ACCESS_CLIENT_SECRET",
      },
      enabled: true,
    };
  }
  try {
    const next = schema.parse({ ...config, servers: [...config.servers, server] });
    const candidate = next.servers[next.servers.length - 1];
    if (candidate.deployment === "managed" && candidate.adapter.mode === "codex") {
      const activity = createInteractiveReporter(runtime).start(
        "Building and checking the generated adapter",
      );
      try {
        await ignoreInputWhileWorking(runtime.input, () =>
          runBackgroundTask({ type: "verify", server: candidate, baseDir }),
        );
        activity.complete("Adapter build and MCP checks passed");
        note(
          "The adapter is generated again and reverified during apply. No Worker or secret has been created.",
          "Verification",
          { output },
        );
      } catch (error) {
        activity.fail("Adapter verification failed; no configuration was saved");
        throw error;
      }
    }
    const doc = parseDocument(before);
    doc.addIn(["servers"], server);
    note(stringify(server).trim(), "Proposed configuration", { output });
    while (!answer(await confirm({ message: `Save ${candidate.id} to ${path}?`, ...io }))) {
      if (
        answer(
          await confirm({
            message: "Discard this proposal?",
            initialValue: false,
            ...io,
          }),
        )
      ) {
        generated?.cleanup();
        return undefined;
      }
    }
    if (readFileSync(path, "utf8") !== before)
      throw new Error("Configuration changed during the dialog; no changes were saved");
    const temp = `${path}.${process.pid}.tmp`;
    let createdWorker = false;
    try {
      if (generated && generatedTarget) {
        copyGeneratedWorker(generated.output, generatedTarget);
        createdWorker = true;
      }
      writeFileSync(temp, doc.toString(), { flag: "wx", mode: statSync(path).mode & 0o777 });
      renameSync(temp, path);
    } catch (error) {
      if (createdWorker && generatedTarget)
        rmSync(generatedTarget, { recursive: true, force: true });
      throw error;
    } finally {
      generated?.cleanup();
      try {
        unlinkSync(temp);
      } catch {}
    }
    return { id: candidate.id, config: path };
  } finally {
    generated?.cleanup();
  }
}
