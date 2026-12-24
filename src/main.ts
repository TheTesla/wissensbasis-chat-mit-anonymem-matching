import { existsSync } from "node:fs";
if (existsSync(".env")) process.loadEnvFile(".env");
// Ein leerer Wert würde andere Anmeldearten (z. B. `ant auth login`) verdecken.
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;
const { createApp } = await import("./server.ts");
const port = Number(process.env.PORT || 3000), host = process.env.HOST || "127.0.0.1";
createApp(process.env.DB_PATH || "data/wissensnetz.db").app
  .listen(port, host, () => console.log(`Wissensnetz läuft auf http://${host}:${port}`));
