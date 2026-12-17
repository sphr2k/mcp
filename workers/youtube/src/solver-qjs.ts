// Runs the pinned yt-dlp-ejs scripts in QuickJS-WASM. Workerd only: it imports the
// scripts and the WASM binary through bundler suffixes, so tests inject a fake SolveFn.
import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import wasmModule from "../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm?module";
import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import CORE from "../vendor/yt-dlp-ejs/core.min.js?raw";
import LIB from "../vendor/yt-dlp-ejs/lib.min.js?raw";
import type { SolveFn, SolverOutput } from "./solver";

const PRELUDE = `globalThis.console = { log(){}, warn(){}, error(){}, info(){}, debug(){} };\n`;
const SHIM = `
function require(name) {
  const result = (lib?.lib ?? lib)[name];
  if (!result) { throw "Missing library: " + name; }
  return result;
}
if (typeof structuredClone !== "function") {
  globalThis.structuredClone = function (x) { return JSON.parse(JSON.stringify(x)); };
}
`;
const SCRIPT = `${PRELUDE}${LIB}${SHIM}${CORE}
globalThis.__out = JSON.stringify(jsc.default(JSON.parse(globalThis.__input)));`;

// One WASM instance per isolate: every new instance keeps its linear memory for good.
let moduleOnce: ReturnType<typeof newQuickJSWASMModuleFromVariant> | undefined;

export const qjsSolve: SolveFn = async (input) => {
  moduleOnce ??= newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, { wasmModule }));
  const quickjs = await moduleOnce;
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(96 * 1024 * 1024);
  runtime.setMaxStackSize(0);
  const vm = runtime.newContext();
  try {
    const inputHandle = vm.newString(JSON.stringify(input));
    vm.setProp(vm.global, "__input", inputHandle);
    inputHandle.dispose();
    const result = vm.evalCode(SCRIPT, "solver.js");
    if (result.error) {
      const error = vm.dump(result.error);
      result.error.dispose();
      throw new Error(`solver threw: ${JSON.stringify(error).slice(0, 400)}`);
    }
    result.value.dispose();
    const outHandle = vm.getProp(vm.global, "__out");
    const out = vm.getString(outHandle);
    outHandle.dispose();
    return JSON.parse(out) as SolverOutput;
  } finally {
    vm.dispose();
    runtime.dispose();
  }
};
