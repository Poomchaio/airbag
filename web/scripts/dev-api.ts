// Local server for the demo API (dev only). Serves POST /api/demo on PORT (default 3001); `vite dev` proxies /api here.
//   node --env-file-if-exists=.env.server scripts/dev-api.ts            # source (api/demo.ts)
//   node scripts/dev-api.ts .vercel/output/functions/api/demo.func/api/demo.mjs   # the built bundle
// Env: RPC_URL, OWNER_PRIVATE_KEY, LIQUIDATOR_PRIVATE_KEY, AGENT_PRIVATE_KEY (+ HCS vars for testnet), DEPLOYMENT_FILE.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const entry = process.argv[2] ? pathToFileURL(resolve(process.argv[2])).href : "../api/demo.ts";
const { default: handler } = (await import(entry)) as { default: (req: IncomingMessage, res: ServerResponse) => Promise<void> };
const port = Number(process.env.PORT ?? 3001);
createServer((req, res) => {
  if (req.url?.split("?")[0] !== "/api/demo") {
    res.statusCode = 404;
    return res.end();
  }
  void handler(req, res);
}).listen(port, "127.0.0.1", () => console.log(`demo API on http://127.0.0.1:${port}/api/demo (${entry})`));
