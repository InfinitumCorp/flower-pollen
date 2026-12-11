// Glue shim (not part of upstream): upstream imports "./format.js"; this repo runs TypeScript
// directly via node --experimental-strip-types, so the .js specifier resolves to this file.
export * from "./format.ts";
