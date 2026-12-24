import { startMock } from "./mock.ts";
await startMock();
const { createApp } = await import("../src/server.ts");
const port = Number(process.env.PORT || 3000);
createApp(process.env.DB_PATH || "data/demo.db").app.listen(port, "127.0.0.1", () =>
  console.log(`DEMO mit simulierten Antworten (kein echtes Claude): http://127.0.0.1:${port}`));
