import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { recordEvent, resetStats, snapshot } from "../server/stats";
import { buildPipeline, toDeliveryView, type Recent } from "../server/pipeline";
import type { DeliveryDoc, Rule } from "../server/types";

beforeEach(() => resetStats());

// ---------- stats ----------
test("stats: counts events in the last minute and keeps the highest height", () => {
    const t = 1_700_000_000_000;
    for (let i = 0; i < 5; i++) recordEvent("native", 100 + i, t + i * 1000);
    recordEvent("native", 90, t + 6000); // lower height must not move the block height back
    const n = snapshot(t + 7000).find((s) => s.vm === "native")!;
    assert.equal(n.perMin, 6);
    assert.equal(n.height, 104);
    assert.equal(snapshot(t + 7000).find((s) => s.vm === "evm")!.perMin, 0);
});
test("stats: events older than a minute drop out and slots are reused", () => {
    const t = 1_700_000_000_000;
    recordEvent("evm", 1, t);
    assert.equal(snapshot(t + 59_000).find((s) => s.vm === "evm")!.perMin, 1);
    assert.equal(snapshot(t + 61_000).find((s) => s.vm === "evm")!.perMin, 0);
    recordEvent("evm", 2, t + 60_000); // same slot as the first event, one minute later
    const e = snapshot(t + 60_500).find((s) => s.vm === "evm")!;
    assert.equal(e.perMin, 1);
});

// ---------- pipeline ----------
const rid = () => new ObjectId();
const rule = (name: string, vm: string, id = rid()) => ({ _id: id, userId: "u", name, vm, channel: "email", target: "a@b.co", createdAt: new Date(), spec: {} }) as unknown as Rule;
const rec = (ruleId: ObjectId, channel: string, status: string, attempts = 1, at = Date.now()) => ({ ruleId, channel, status, attempts, createdAt: new Date(at) }) as Recent;
const base = { enabled: { native: true, evm: true, svm: false }, stats: [] as ReturnType<typeof snapshot>, rules: [] as Rule[], recent: [] as Recent[], trace: [] as DeliveryDoc[] };

test("pipeline: source status is ok, idle or off", () => {
    const now = 1_700_000_100_000;
    const stats = [
        { vm: "native" as const, height: 500, perMin: 12, lastAt: now - 5_000 },
        { vm: "evm" as const, height: 70, perMin: 0, lastAt: now - 600_000 },
        { vm: "svm" as const, height: 0, perMin: 0, lastAt: 0 },
    ];
    const p = buildPipeline({ ...base, now, stats });
    assert.deepEqual(p.sources.map((s) => s.status), ["ok", "idle", "off"]);
    assert.equal(p.ingestPerMin, 12);
    assert.equal(p.sources[0].height, 500);
});
test("pipeline: rules get their own 24h match counts", () => {
    const a = rule("a", "native"), b = rule("b", "evm");
    const p = buildPipeline({ ...base, now: Date.now(), rules: [a, b], recent: [rec(a._id, "email", "sent"), rec(a._id, "email", "sent"), rec(b._id, "webhook", "sent")] });
    assert.deepEqual(p.rules.map((r) => [r.name, r.matches24h]), [["a", 2], ["b", 1]]);
    assert.equal(p.deliveries24h, 3);
});
test("pipeline: destination success rate counts finished deliveries only; retries count as failing", () => {
    const r = rid();
    const recent = [
        ...Array.from({ length: 70 }, () => rec(r, "webhook", "sent")),
        rec(r, "webhook", "failed", 3),
        rec(r, "webhook", "pending", 1), // retrying
        rec(r, "webhook", "pending", 0), // queued, not failing
    ];
    const w = buildPipeline({ ...base, now: Date.now(), recent }).destinations.find((d) => d.channel === "webhook")!;
    assert.equal(w.sent, 70);
    assert.equal(w.failing, 2);
    assert.equal(w.successRate, 98.6); // 70 / 71
    const t = buildPipeline({ ...base, now: Date.now(), recent }).destinations.find((d) => d.channel === "telegram")!;
    assert.equal(t.successRate, null); // nothing finished yet: no rate, not 0%
    assert.equal(t.lastAt, null);
});
test("pipeline: destinations always list telegram, webhook, email in that order", () => {
    assert.deepEqual(buildPipeline({ ...base, now: Date.now() }).destinations.map((d) => d.channel), ["telegram", "webhook", "email"]);
});

const doc = (over: Partial<DeliveryDoc> = {}) => ({
    _id: rid(), userId: "u", ruleId: rid(), ruleName: "r", channel: "telegram", target: "1", eventId: "e", status: "sent", attempts: 1,
    payload: { rule: "r", vm: "native", txHash: "ABC", height: 1, summary: {} },
    createdAt: new Date("2026-11-29T14:00:00.500Z"), updatedAt: new Date("2026-11-29T14:00:01.000Z"), ...over,
}) as DeliveryDoc;

test("delivery view uses the stored timestamps when present", () => {
    const v = toDeliveryView(doc({ receivedAt: new Date("2026-11-29T14:00:00.100Z"), sentAt: new Date("2026-11-29T14:00:00.800Z") }));
    assert.equal(v.receivedAt, "2026-11-29T14:00:00.100Z");
    assert.equal(v.matchedAt, "2026-11-29T14:00:00.500Z");
    assert.equal(v.sentAt, "2026-11-29T14:00:00.800Z");
    assert.equal(v.maxAttempts, 3);
});
test("delivery view falls back for older records without a trace", () => {
    const v = toDeliveryView(doc());
    assert.equal(v.receivedAt, "2026-11-29T14:00:00.500Z"); // falls back to the match time
    assert.equal(v.sentAt, "2026-11-29T14:00:01.000Z"); // falls back to the last update, because it was sent
    assert.equal(toDeliveryView(doc({ status: "failed" })).sentAt, null); // never sent: no sent time
});