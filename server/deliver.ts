import { ObjectId } from "mongodb";
import { UnrecoverableError, Worker } from "bullmq";
import { log } from "./config";
import { deliveries, makeRedis } from "./db";
import { send } from "./channels";

// Queue retries 3 times with exponential backoff (see db.ts). This worker records the outcome.
export function startDeliverer() {
  const worker = new Worker<{ deliveryId: string }>(
    "deliveries",
    async (job) => {
      const _id = new ObjectId(job.data.deliveryId);
      const d = await deliveries.findOne({ _id });
      if (!d || d.status === "sent") return;
      const started = Date.now();
      try {
        await send(d.channel, d.target, d.payload);
        const at = new Date();
        await deliveries.updateOne(
          { _id },
          {
            $set: { status: "sent", attempts: job.attemptsMade + 1, updatedAt: at, sentAt: at },
            $unset: { lastError: "" },
            $push: { log: { at, ms: Date.now() - started, ok: true } },
          },
        );
      } catch (e) {
        const at = new Date();
        const error = (e as Error).message;
        await deliveries.updateOne(
          { _id },
          {
            $set: { attempts: job.attemptsMade + 1, lastError: error, updatedAt: at },
            $push: { log: { at, ms: Date.now() - started, ok: false, error } },
          },
        );
        throw e; // let BullMQ schedule the retry
      }
    },
    { connection: makeRedis(), concurrency: 5 },
  );

  worker.on("failed", async (job, err) => {
    if (!job) return;
    const attempts = job.opts.attempts ?? 1;
    // UnrecoverableError (e.g. an address the provider refuses) ends the job without using up its retries.
    const final = err instanceof UnrecoverableError || err.name === "UnrecoverableError" || job.attemptsMade >= attempts;
    if (final) {
      await deliveries.updateOne({ _id: new ObjectId(job.data.deliveryId) }, { $set: { status: "failed", updatedAt: new Date() } });
      log(`delivery ${job.data.deliveryId} failed permanently:`, err.message);
    }
  });
  log("deliverer running");
}