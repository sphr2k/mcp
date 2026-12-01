import { isCancel, password } from "@clack/prompts";
import { UserCancelledError, type Runtime } from "@sphr2k/clackcli";
import type { ReconcileState } from "./reconcile";

export function readDopplerSecret({
  project,
  config,
  key,
}: {
  project: string;
  config: string;
  key: string;
}): string {
  const error = `Cannot read Doppler secret ${key} from ${project}/${config}. Check Doppler CLI authentication and config access.`;
  try {
    const result = Bun.spawnSync(
      [
        "doppler",
        "secrets",
        "get",
        key,
        "--project",
        project,
        "--config",
        config,
        "--plain",
        "--silent",
      ],
      { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    const value = result.stdout.toString().replace(/\r?\n$/, "");
    if (result.success && value.trim() && !/[\r\n\0]/.test(value)) return value;
  } catch {
    // Surface only the secret reference, even if the CLI fails to start.
  }
  throw new Error(error);
}

export async function collectWorkerSecrets(
  state: ReconcileState,
  environment: Readonly<Record<string, string | undefined>>,
  ask?: (env: string, worker: string, binding: string) => Promise<string>,
): Promise<Record<string, string>> {
  const values: Record<string, string> = {};
  for (const op of state.operations) {
    if (op.type !== "deploy-worker" || (op.reason !== "new" && op.reason !== "replace")) continue;
    for (const [binding, { env }] of Object.entries(op.server.worker.secrets)) {
      if (values[env]) continue;
      const value = environment[env] || (ask && (await ask(env, op.server.worker.name, binding)));
      if (!value)
        throw new Error(
          `Missing required environment secret ${env} for Worker ${op.server.worker.name} binding ${binding}`,
        );
      values[env] = value;
    }
  }
  return values;
}

export function interactiveSecretPrompt(runtime: Runtime) {
  return async (env: string, worker: string, binding: string): Promise<string> => {
    const value = await password({
      message: `Secret ${binding} for ${worker} (${env})`,
      validate: (value = "") => (value ? undefined : "A value is required"),
      input: runtime.input,
      output: runtime.stderr,
    });
    if (isCancel(value)) throw new UserCancelledError();
    return value;
  };
}
