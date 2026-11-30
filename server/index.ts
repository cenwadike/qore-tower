import "dotenv/config";
import express from "express";
import { config, log } from "./config";
import { initDb, mongo, redis } from "./db";
import { api, health } from "./api";
import { startMatcher } from "./matcher";
import { startDeliverer } from "./deliver";
import { startListeners } from "./listeners";
import { startTelegramHelper } from "./channels";
import { mountWeb } from "./web";

await initDb();
await startMatcher();
startDeliverer();
startListeners();
startTelegramHelper();

const app = express();
app.use(express.json({ limit: "100kb" }));
app.get("/health", async (_req, res) => res.json(await health()));
app.use("/api", api);
mountWeb(app);

const server = app.listen(config.PORT, () => log(`API listening on http://localhost:${config.PORT}`));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    log("shutting down");
    server.close();
    await mongo.close();
    redis.disconnect();
    process.exit(0);
  });
}
