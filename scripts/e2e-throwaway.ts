/**
 * Runs the app against a temporary local MongoDB, so browser specs that really
 * save can run without touching the shared dev database:
 *
 *   pnpm exec tsx scripts/e2e-throwaway.ts
 *   E2E_THROWAWAY=1 PLAYWRIGHT_BASE_URL=http://localhost:3200 pnpm exec playwright test <spec>
 *
 * Email and billing keys are blanked. `POST :3201/restart` kills the server the
 * hard way (a crash, not a shutdown) and starts it again.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { createServer } from "node:http";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const MONGO_PORT = 27217;
const APP_PORT = 3200;
const CONTROL_PORT = 3201;
const DATABASE_URL = `mongodb://127.0.0.1:${MONGO_PORT}/gallurio_e2e?replicaSet=rs0`;

const env = {
  ...process.env,
  DATABASE_URL,
  PORT: String(APP_PORT),
  NEXT_PUBLIC_APP_URL: `http://localhost:${APP_PORT}`,
  RESEND_API_KEY: "",
  LEMONSQUEEZY_API_KEY: "",
  OPENEXCHANGERATES_APP_ID: "",
  NODE_ENV: "development" as const,
};
const tsx = (file: string) => [process.execPath, ["node_modules/tsx/dist/cli.mjs", file]] as const;

let app: ChildProcess | null = null;

function startApp() {
  const [cmd, args] = tsx("server.ts");
  app = spawn(cmd, args, { env, stdio: "inherit" });
}

function killApp() {
  if (!app?.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(app.pid), "/T", "/F"]);
  else app.kill("SIGKILL");
  app = null;
}

async function main() {
  const mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1, name: "rs0", ip: "127.0.0.1" },
    instanceOpts: [{ port: MONGO_PORT, launchTimeout: 60_000 }],
  });
  // The seed wipes whatever it connects to: refuse if our database isn't the one on that port.
  if (!mongo.getUri().startsWith(`mongodb://127.0.0.1:${MONGO_PORT}/`)) throw new Error("unexpected database address");

  const [cmd, args] = tsx("lib/db/seed.ts");
  // Not spawnSync: blocking here would stop draining mongod's log pipe and freeze it.
  const code = await new Promise((resolve) => spawn(cmd, args, { env, stdio: "inherit" }).on("exit", resolve));
  if (code !== 0) throw new Error("seed failed");
  startApp();

  const control = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/restart") {
      killApp();
      // A dev server killed mid-write leaves a broken compile cache that answers 404 everywhere.
      rmSync(".next/dev", { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      startApp();
      res.end("restarting");
    } else if (req.method === "POST" && req.url === "/stop") {
      res.end("stopping");
      void stop();
    } else res.writeHead(404).end();
  }).listen(CONTROL_PORT, "127.0.0.1");

  async function stop() {
    control.close();
    killApp();
    await mongo.stop();
    process.exit(0);
  }
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

main().catch((error) => {
  console.error(error);
  killApp();
  process.exit(1);
});
