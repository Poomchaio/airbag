// Vercel Build Output API v3 (https://vercel.com/docs/build-output-api/v3): static panel + one Node function.
// Run after `vite build` (pnpm build:vercel does both), then `vercel deploy --prebuilt` from web/.
// The function imports ../agent and ../contracts, so it is bundled here into one ESM file instead of relying on
// Vercel's per-file transpile; the planner prompt ships next to it at the path planner.ts reads.
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const web = fileURLToPath(new URL("..", import.meta.url));
const out = `${web}.vercel/output`;
const func = `${out}/functions/api/demo.func`;
if (!existsSync(`${web}dist/index.html`)) throw new Error("run `vite build` first (dist/ missing)");

rmSync(out, { recursive: true, force: true });
mkdirSync(func, { recursive: true });
cpSync(`${web}dist`, `${out}/static`, { recursive: true, filter: (src) => !src.includes("/.vercel") });

await build({
  configFile: false,
  root: web,
  logLevel: "warn",
  ssr: { noExternal: true, target: "node" },
  build: {
    ssr: "api/demo.ts",
    outDir: `${func}/api`,
    emptyOutDir: true,
    target: "node22",
    minify: false,
    copyPublicDir: false,
    rolldownOptions: {
      output: {
        format: "es",
        entryFileNames: "demo.mjs",
        codeSplitting: false,
        // Bundled CommonJS deps (@hashgraph/sdk, grpc) call require() for node builtins.
        banner: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);',
      },
    },
  },
});

// planner.ts reads new URL("../prompts/rescue-planner.md", import.meta.url): bundle at api/demo.mjs -> prompts/ at the function root.
mkdirSync(`${func}/prompts`, { recursive: true });
cpSync(`${web}../agent/prompts/rescue-planner.md`, `${func}/prompts/rescue-planner.md`);
writeFileSync(
  `${func}/.vc-config.json`,
  JSON.stringify({ runtime: "nodejs22.x", handler: "api/demo.mjs", launcherType: "Nodejs", shouldAddHelpers: false, maxDuration: 300 }, null, 2),
);
// Security headers on every response (static and function), then normal filesystem routing.
const headers = { "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "strict-origin-when-cross-origin" };
writeFileSync(`${out}/config.json`, JSON.stringify({ version: 3, routes: [{ src: "/(.*)", headers, continue: true }, { handle: "filesystem" }] }, null, 2));
console.log(`Build Output written to ${out}`);
