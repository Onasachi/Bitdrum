/**
 * Serves the passkey page's signer bundle at /signer.js. Production serves the
 * file `npm run build` made (dist/signer-web/signer.js); development and tests
 * build it once on demand from src/signer/browser.ts with esbuild.
 */
import fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** dist/signer/serve.js → dist/signer-web/signer.js; src/signer/serve.ts has none, so it builds. */
const BUILT = path.join(HERE, "..", "signer-web", "signer.js");
let bundle: Promise<Buffer> | undefined;

function load(): Promise<Buffer> {
  return (bundle ??= (async () => {
    if (fs.existsSync(BUILT)) return fs.readFileSync(BUILT);
    const { build } = await import("esbuild");
    const out = await build({ entryPoints: [path.join(HERE, "browser.ts")], bundle: true, format: "esm", platform: "browser", target: "es2022", minify: true, legalComments: "none", write: false, logLevel: "silent" });
    return Buffer.from(out.outputFiles[0]!.contents);
  })().catch((err) => {
    bundle = undefined;
    throw err;
  }));
}

export async function serveSignerBundle(res: http.ServerResponse): Promise<void> {
  try {
    const body = await load();
    res.writeHead(200, { "Content-Type": "text/javascript", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
    res.end(body);
  } catch {
    res.writeHead(503, { "Content-Type": "text/plain" }).end("The signer isn't available.");
  }
}
