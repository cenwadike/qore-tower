import { Router } from "express";
import { ObjectId } from "mongodb";
import { config } from "./config";
import { requireAuth, requireSession } from "./auth";
import { channelStatus, validateTarget } from "./channels";
import { generateKey, hashKey, keyPrefix } from "./apikeys";
import { apikeys, cursors, deliveries, eventsQueue, redis, RULES_CHANGED, rules } from "./db";
import { findIdenticalRule } from "./match";
import { buildPipeline, toDeliveryView } from "./pipeline";
import { recordEvent, snapshot } from "./stats";
import { createRuleSchema, type ChainEvent, type Rule } from "./types";

export const api = Router();
const MAX_RULES_PER_USER = 25;

api.get("/rules", requireAuth, async (req, res) => {
  const list = await rules.find({ userId: req.userId! }).sort({ createdAt: -1 }).toArray();
  res.json(list.map(({ _id, userId: _u, ...rest }) => ({ id: _id.toHexString(), ...rest })));
});

api.post("/rules", requireAuth, async (req, res) => {
  const parsed = createRuleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
  }
  const bad = validateTarget(parsed.data.channel, parsed.data.target);
  if (bad) return res.status(400).json({ error: bad });
  const mine = await rules.find({ userId: req.userId! }).toArray();
  if (mine.length >= MAX_RULES_PER_USER) {
    return res.status(400).json({ error: `Limit of ${MAX_RULES_PER_USER} alerts reached` });
  }
  const dup = findIdenticalRule(mine, parsed.data);
  if (dup) return res.status(409).json({ error: `You already have this exact alert ("${dup.name}")` });
  const rule = { ...parsed.data, _id: new ObjectId(), userId: req.userId!, createdAt: new Date() } as Rule;
  await rules.insertOne(rule);
  await redis.publish(RULES_CHANGED, "1");
  res.status(201).json({ id: rule._id.toHexString() });
});

api.delete("/rules/:id", requireAuth, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(404).json({ error: "Not found" });
  const r = await rules.deleteOne({ _id: new ObjectId(req.params.id), userId: req.userId! });
  if (!r.deletedCount) return res.status(404).json({ error: "Not found" });
  await redis.publish(RULES_CHANGED, "1");
  res.status(204).end();
});

api.get("/deliveries", requireAuth, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 10, 50);
  const list = await deliveries.find({ userId: req.userId! }).sort({ createdAt: -1 }).limit(limit).toArray();
  res.json(list.map(toDeliveryView));
});

// Everything the Pipeline screen needs, in one call.
api.get("/pipeline", requireAuth, async (req, res) => {
  const userId = req.userId!;
  const since = new Date(Date.now() - 86_400_000);
  const [myRules, recent, trace] = await Promise.all([
    rules.find({ userId }).sort({ createdAt: -1 }).toArray(),
    deliveries
      .find({ userId, createdAt: { $gte: since } }, { projection: { ruleId: 1, channel: 1, status: 1, attempts: 1, createdAt: 1 } })
      .limit(20_000) // plenty for a day of one user's alerts; counts above this would be understated
      .toArray(),
    deliveries.find({ userId }).sort({ createdAt: -1 }).limit(5).toArray(),
  ]);
  res.json(
    buildPipeline({
      now: Date.now(),
      enabled: { native: config.ENABLE_NATIVE, evm: config.ENABLE_EVM, svm: config.ENABLE_SVM },
      stats: snapshot(),
      rules: myRules,
      recent,
      trace,
    }),
  );
});

api.get("/channels", requireAuth, (_req, res) => res.json(channelStatus()));

// ---------- API keys (managed from the browser session only) ----------
const MAX_KEYS_PER_USER = 10;

api.get("/keys", requireSession, async (req, res) => {
  const list = await apikeys.find({ userId: req.userId! }).sort({ createdAt: -1 }).toArray();
  res.json(list.map((k) => ({ id: k._id.toHexString(), name: k.name, prefix: k.prefix, createdAt: k.createdAt.toISOString(), lastUsedAt: k.lastUsedAt?.toISOString() ?? null })));
});

api.post("/keys", requireSession, async (req, res) => {
  const name = String(req.body?.name ?? "").trim().slice(0, 60);
  if (!name) return res.status(400).json({ error: "Give the key a name" });
  if ((await apikeys.countDocuments({ userId: req.userId! })) >= MAX_KEYS_PER_USER) {
    return res.status(400).json({ error: `Limit of ${MAX_KEYS_PER_USER} keys reached. Revoke one first.` });
  }
  const key = generateKey();
  const doc = { _id: new ObjectId(), userId: req.userId!, name, hash: hashKey(key), prefix: keyPrefix(key), createdAt: new Date() };
  await apikeys.insertOne(doc);
  res.status(201).json({ id: doc._id.toHexString(), name, prefix: doc.prefix, key }); // the only time the full key is ever returned
});

api.delete("/keys/:id", requireSession, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) return res.status(404).json({ error: "Not found" });
  const r = await apikeys.deleteOne({ _id: new ObjectId(req.params.id), userId: req.userId! });
  if (!r.deletedCount) return res.status(404).json({ error: "Not found" });
  res.status(204).end();
});

// Dev only: push a hand-made event into the queue to test matching and delivery without waiting for the chain.
if (config.DEV_ENDPOINTS) {
  api.post("/dev/test-event", async (req, res) => {
    const ev = req.body as ChainEvent;
    if (!ev?.id || !["native", "evm", "svm"].includes(ev.vm)) return res.status(400).json({ error: "Body must be a ChainEvent" });
    ev.receivedAt ??= Date.now();
    recordEvent(ev.vm, ev.height ?? 0, ev.receivedAt);
    await eventsQueue.add("event", ev, { jobId: ev.id });
    res.status(202).json({ queued: ev.id });
  });
}

export const health = async () => ({
  ok: true,
  cursors: await cursors.find({}).toArray(),
});