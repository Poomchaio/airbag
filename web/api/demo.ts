// Vercel function POST /api/demo (bundled by scripts/build-vercel.ts). Logic lives in server/demo.ts.
import "./env-defaults.ts";
import { readFileSync } from "node:fs";
import deployment296 from "../../contracts/deployments/296.json" with { type: "json" };
import type { Deployment } from "../../agent/src/config.ts";
import { runOnce } from "../../agent/src/tick.ts";
import { demoHandler, envFromProcess, type DemoDeployment } from "../server/demo.ts";

// DEPLOYMENT_FILE (server env, same name the agent uses) points a local run at another deployment, e.g. anvil's 31337.json.
const file = process.env.DEPLOYMENT_FILE;
const deployment = (file ? JSON.parse(readFileSync(file, "utf8")) : deployment296) as DemoDeployment & Deployment;

export default demoHandler(() => envFromProcess(deployment, (minBlock) => runOnce({ deployment, minBlock })));
