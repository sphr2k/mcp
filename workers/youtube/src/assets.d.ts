declare module "*?raw" {
  const text: string;
  export default text;
}
declare module "*?module" {
  const wasm: WebAssembly.Module;
  export default wasm;
}
