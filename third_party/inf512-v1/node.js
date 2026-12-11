// Glue shim (not part of upstream): upstream imports "./node.js"; this repo runs TypeScript
// directly via node --experimental-strip-types, so the .js specifier resolves to this file.
export * from "./node.ts";
