import { loadConfig } from "./config.js";
import { HeadscaleRestClient } from "./headscale.js";
import { PostgresStore } from "./store.js";
import { createWebShellServer, listen } from "./server.js";

const config = loadConfig();
const store = await PostgresStore.connect(config.databaseUrl);
const server = createWebShellServer({ config, store, headscale: new HeadscaleRestClient(config) });
await listen(server, config.port);
console.log(JSON.stringify({ event: "web_shell_listening", port: config.port }));

let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await store.close();
}
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
