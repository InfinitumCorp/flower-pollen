# Vendored: inf512-v1 reference implementation

- Upstream repo: `InfinitumCorp/infinitum-crypto`, branch `feat/inf512-v1`
- Upstream commit: `6d7b7751354059ee594cf3635e9cdf07780da371` ("Add README and SECURITY-ENCRYPTION.md")
- Vendored into `third_party/inf512-v1/`: `src/format.ts`, `src/node.ts`, `src/web.ts`, `src/index.ts`
  and `vectors/inf512-v1.json`, **byte-identical** to upstream (checked with `cmp`).
  Upstream's `README.md` / `SECURITY-ENCRYPTION.md` live at the upstream repo; this repo carries its
  own `SECURITY-ENCRYPTION.md` describing the integration here.

## Local additions (not part of upstream)

- `format.js` and `node.js` are two one-line glue shims. Upstream sources import `"./format.js"` /
  `"./node.js"`; flower-pollen runs TypeScript directly with Node's type stripping (no build step), so
  those specifiers must resolve to files on disk. Each shim re-exports the adjacent `.ts` file.
  `index.ts` is imported as `.ts` directly and needs no shim.
- `UPSTREAM.md` (this file).

The frozen envelope (`INF5|1|alg|kdf|flags|...`) and `vectors/inf512-v1.json` are the contract:
do not edit either. Regenerating vectors happens upstream only.
