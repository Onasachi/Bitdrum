// Bundles the passkey page's signer (src/signer/browser.ts) into one browser
// module, served at /signer.js. Run by `npm run build`; the server builds it
// on demand when this file is missing (development and tests).
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const SIGNER_ENTRY = path.join(root, "src/signer/browser.ts");
export const SIGNER_OUT = path.join(root, "dist/signer-web/signer.js");

export async function buildSigner(outfile = SIGNER_OUT) {
  await build({ entryPoints: [SIGNER_ENTRY], bundle: true, format: "esm", platform: "browser", target: "es2022", minify: true, legalComments: "none", outfile, logLevel: "warning" });
  return outfile;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await buildSigner();
  console.log(`signer bundle: ${path.relative(root, out)}`);
}
