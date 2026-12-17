// Assembles the script that runs yt-dlp-ejs inside a bare JS engine (QuickJS). Pure
// string work, shared by the Worker (solver-qjs.ts) and the canary (canary.ts).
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

export function buildSolverScript(lib: string, core: string): string {
  return `${PRELUDE}${lib}${SHIM}${core}
globalThis.__out = JSON.stringify(jsc.default(JSON.parse(globalThis.__input)));`;
}
