import { ObjectId } from "mongodb";
import { Worker } from "bullmq";
import { log } from "./config";
import { deliveries, deliveriesQueue, makeRedis, redis, RULES_CHANGED, rules } from "./db";
import { buildIndex, dedupeKey, isWatchedBy, matchRule, rulesForEvent, type RuleIndex } from "./match";
import type { ChainEvent, DeliveryDoc } from "./types";

// In-memory copy of all rules, indexed so each event only meets rules that could match it.
let index: RuleIndex = buildIndex([]);

export async function loadRules() {
  const all = await rules.find({}).toArray();
  index = buildIndex(all);
  const evm = all.filter((r) => r.vm === "evm").length;
  log(`rules loaded: native=${index.native.length} evm=${evm} svm=${index.svm.length}`);
}

/** Cheap pre-check so listeners don't push events no rule could ever match. */
export function isWatched(ev: ChainEvent): boolean {
  return isWatchedBy(index, ev);
}

async function processEvent(ev: ChainEvent) {
  for (const rule of rulesForEvent(index, ev)) {
    const summary = matchRule(rule, ev);
    if (!summary) continue;

    // Idempotency: one delivery per (identical rule, event). Covers an event arriving twice AND
    // duplicate rules a user already has: identical rules share the key, so only the first notifies.
    const fresh = await redis.set(dedupeKey(rule, ev), "1", "EX", 86_400, "NX");
    if (!fresh) continue;

    const now = new Date();
    const doc: DeliveryDoc = {
      _id: new ObjectId(),
      userId: rule.userId,
      ruleId: rule._id,
      ruleName: rule.name,
      channel: rule.channel,
      target: rule.target,
      eventId: ev.id,
      status: "pending",
      attempts: 0,
      receivedAt: new Date(ev.receivedAt ?? now.getTime()),
      payload: { rule: rule.name, vm: ev.vm, txHash: ev.txHash, height: ev.height, summary },
      createdAt: now,
      updatedAt: now,
    };
    try {
      await deliveries.insertOne(doc);
    } catch (e) {
      if ((e as { code?: number }).code === 11000) continue; // duplicate, already handled
      throw e;
    }
    await deliveriesQueue.add("send", { deliveryId: doc._id.toHexString() }, { jobId: `d-${doc._id.toHexString()}` });
  }
}

export async function startMatcher() {
  await loadRules();

  // API publishes this when a rule is created or deleted.
  const sub = makeRedis();
  await sub.subscribe(RULES_CHANGED);
  sub.on("message", () => loadRules().catch((e) => log("rule reload failed:", e.message)));
  setInterval(() => loadRules().catch((e) => log("rule reload failed:", e.message)), 60_000); // safety net

  const worker = new Worker<ChainEvent>("events", (job) => processEvent(job.data), {
    connection: makeRedis(),
    concurrency: 10,
  });
  worker.on("failed", (job, err) => log(`event job ${job?.id} failed:`, err.message));
  log("matcher running");
}