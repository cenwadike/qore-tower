import { createSubscriptionClient, subscribeTx, type SubscriptionClient, type TxEventLike } from "@qorechain/sdk";
import { createEvmSubscriptionClient, watchEvent } from "@qorechain/evm";
import { onLogs } from "@qorechain/svm";
import { Connection } from "@solana/web3.js";
import { config, log } from "./config";
import { dropFeePayments } from "./fees";
import { cursors, eventsQueue } from "./db";
import { isWatched } from "./matcher";
import { recordEvent } from "./stats";
import { toWebsocketUrl } from "./url";
import type { ChainEvent, NativeEvent } from "./types";

// ---------- shared ----------

const lastHeight: Record<string, number> = {};
const dirty = new Set<string>();

function noteHeight(vm: string, height: number) {
  if (height > (lastHeight[vm] ?? 0)) {
    lastHeight[vm] = height;
    dirty.add(vm);
  }
}

// Save "last seen height" per VM every 5s (used by /health; v1 does not backfill from it).
function startCursorFlush() {
  setInterval(async () => {
    for (const vm of [...dirty]) {
      dirty.delete(vm);
      await cursors
        .updateOne({ _id: vm }, { $set: { height: lastHeight[vm], updatedAt: new Date() } }, { upsert: true })
        .catch((e) => log("cursor save failed:", e.message));
    }
  }, 5000);
}

function describe(ev: ChainEvent): string {
  if (ev.vm === "native") return `native h=${ev.height} tx=${ev.txHash.slice(0, 12)} events=${[...new Set(ev.events.map((e) => e.type))].join(",") || "(none/failed)"}`;
  if (ev.vm === "evm") return `evm h=${ev.height} contract=${ev.address} topic0=${(ev.topics[0] ?? "").slice(0, 10)}`;
  return `svm slot=${ev.height} sig=${ev.txHash.slice(0, 12)}`;
}

async function push(ev: ChainEvent) {
  ev.receivedAt = Date.now();
  noteHeight(ev.vm, ev.height);
  recordEvent(ev.vm, ev.height, ev.receivedAt); // feeds the Pipeline view's events/min and block height
  const watched = isWatched(ev);
  if (config.DEBUG_EVENTS) log("event:", describe(ev), watched ? "-> queued" : "-> ignored (no rule)");
  if (!watched) return;
  try {
    await eventsQueue.add("event", ev, { jobId: ev.id }); // same id = ignored, so replays are harmless
  } catch (e) {
    log("enqueue failed:", (e as Error).message);
  }
}

// ---------- Native (Cosmos consensus RPC) ----------

const text = (v: unknown) => (typeof v === "string" ? v : v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : String(v ?? ""));

function extractNativeEvents(result: unknown): NativeEvent["events"] {
  const r = result as { code?: number; events?: { type: string; attributes?: { key: unknown; value?: unknown }[] }[] } | undefined;
  if (!r || (r.code !== undefined && r.code !== 0)) return []; // failed txs don't trigger alerts
  const events = (r.events ?? []).map((e) => {
    const pairs = (e.attributes ?? []).map((a) => [text(a.key), text(a.value)] as const);
    // attrs: key -> value (last wins). values: every value, so address matching never misses a repeated key.
    return { type: e.type, attrs: Object.fromEntries(pairs), values: pairs.map((p) => p[1]) };
  });
  return dropFeePayments(events); // the fee payment is not what the user did (see fees.ts)
}

export function startNative() {
  const wsUrl = toWebsocketUrl(config.QORE_RPC_URL);
  let attempt = 0;
  const connect = async () => {
    let client: SubscriptionClient | undefined;
    let stop = () => { };
    let restarted = false;
    const restart = (why: string) => {
      if (restarted) return;
      restarted = true;
      try { stop(); client?.disconnect?.(); } catch { /* ignore */ }
      const wait = Math.min(30_000, 1000 * 2 ** attempt++);
      log(`native listener: ${why}; reconnecting in ${wait}ms (last height ${lastHeight.native ?? "none"})`);
      setTimeout(connect, wait);
    };
    try {
      client = await createSubscriptionClient(wsUrl);
      stop = subscribeTx(
        client,
        {}, // all committed txs; matching happens locally
        (tx: TxEventLike) => {
          attempt = 0;
          const hash = Buffer.from(tx.hash).toString("hex").toUpperCase();
          void push({ vm: "native", id: `native-${hash}`, height: tx.height, txHash: hash, events: extractNativeEvents(tx.result) });
        },
        (err) => restart(`stream error: ${(err as Error)?.message ?? err}`),
      );
      log("native listener subscribed to", wsUrl);
    } catch (e) {
      restart(`connect failed: ${(e as Error).message}`);
    }
  };
  connect();
}

// ---------- EVM (viem websocket) ----------

export function startEvm() {
  const client = createEvmSubscriptionClient({ wsUrl: config.QORE_EVM_WS_URL });
  watchEvent(client, {
    onLogs: (logs) => {
      for (const l of logs) {
        if (l.removed || !l.transactionHash || l.logIndex == null || l.blockNumber == null) continue;
        void push({
          vm: "evm",
          id: `evm-${l.transactionHash}-${l.logIndex}`,
          height: Number(l.blockNumber),
          txHash: l.transactionHash,
          logIndex: l.logIndex,
          address: l.address.toLowerCase(),
          topics: [...l.topics],
          data: l.data,
        });
      }
    },
    onError: (e) => log("evm listener error:", e.message),
  });
  log("evm listener subscribed to", config.QORE_EVM_WS_URL);
}

// ---------- SVM (@solana/web3.js) ----------

export function startSvm() {
  const conn = new Connection(config.QORE_SVM_RPC_URL!, {
    commitment: "confirmed",
    ...(config.QORE_SVM_WS_URL ? { wsEndpoint: config.QORE_SVM_WS_URL } : {}),
  });
  // Visible proof of life: is the RPC reachable, and has any log event ever arrived?
  conn.getSlot().then((slot) => log("svm rpc reachable, current slot", slot)).catch((e) => log("svm rpc NOT reachable:", (e as Error).message));
  let seenFirst = false;
  onLogs(conn, "all", (l, ctx) => {
    if (!seenFirst) { seenFirst = true; log("svm: first log event received at slot", ctx.slot); }
    void push({ vm: "svm", id: `svm-${l.signature}`, height: ctx.slot, txHash: l.signature, logs: l.logs, failed: !!l.err });
  }, "confirmed");
  log("svm listener subscribed to", config.QORE_SVM_RPC_URL);
}

export function startListeners() {
  startCursorFlush();
  if (config.ENABLE_NATIVE) startNative();
  if (config.ENABLE_EVM) startEvm();
  if (config.ENABLE_SVM) startSvm();
}