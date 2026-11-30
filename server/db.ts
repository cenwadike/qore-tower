import { MongoClient, type Collection } from "mongodb";
import { Redis } from "ioredis";
import { Queue } from "bullmq";
import { config, log } from "./config";
import { MAX_ATTEMPTS, type ApiKeyDoc, type ChainEvent, type DeliveryDoc, type Rule } from "./types";

// ---------- Redis ----------
// BullMQ needs maxRetriesPerRequest = null. Each queue/worker gets its own connection.
export const makeRedis = () => new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
export const redis = makeRedis(); // dedupe keys + publishing

export const RULES_CHANGED = "rules:changed";

export const eventsQueue = new Queue<ChainEvent>("events", {
  connection: makeRedis(),
  defaultJobOptions: { removeOnComplete: 500, removeOnFail: 500 },
});

export const deliveriesQueue = new Queue<{ deliveryId: string }>("deliveries", {
  connection: makeRedis(),
  defaultJobOptions: {
    attempts: MAX_ATTEMPTS,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: 500,
    removeOnFail: 500,
  },
});

// ---------- MongoDB ----------
export const mongo = new MongoClient(config.MONGO_URL);
export let rules!: Collection<Rule>;
export let deliveries!: Collection<DeliveryDoc>;
export let apikeys!: Collection<ApiKeyDoc>;
export let cursors!: Collection<{ _id: string; height: number; updatedAt: Date }>;

export async function initDb() {
  await mongo.connect();
  const db = mongo.db(config.MONGO_DB);
  rules = db.collection<Rule>("rules");
  deliveries = db.collection<DeliveryDoc>("deliveries");
  cursors = db.collection("cursors");
  apikeys = db.collection<ApiKeyDoc>("apikeys");
  await apikeys.createIndex({ hash: 1 }, { unique: true });
  await apikeys.createIndex({ userId: 1, createdAt: -1 });
  await rules.createIndex({ userId: 1, createdAt: -1 });
  await deliveries.createIndex({ userId: 1, createdAt: -1 });
  await deliveries.createIndex({ ruleId: 1, eventId: 1 }, { unique: true }); // safety net behind Redis dedupe
  log("MongoDB connected");
}