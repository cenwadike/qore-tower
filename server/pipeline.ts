// Builds what the Pipeline screen shows. Pure functions: no database or network in here.
import { MAX_ATTEMPTS, type Channel, type DeliveryDoc, type Rule, type Vm } from "./types";
import type { VmSnapshot } from "./stats";

export interface DeliveryView {
    id: string;
    ruleName: string;
    channel: Channel;
    status: DeliveryDoc["status"];
    attempts: number;
    maxAttempts: number;
    lastError?: string;
    txHash: string;
    receivedAt: string;
    matchedAt: string;
    sentAt: string | null;
}

/** Older deliveries (before traces existed) lack receivedAt/sentAt, so fall back to what they do have. */
export function toDeliveryView(d: DeliveryDoc): DeliveryView {
    return {
        id: d._id.toHexString(),
        ruleName: d.ruleName,
        channel: d.channel,
        status: d.status,
        attempts: d.attempts,
        maxAttempts: MAX_ATTEMPTS,
        lastError: d.lastError,
        txHash: d.payload.txHash,
        receivedAt: (d.receivedAt ?? d.createdAt).toISOString(),
        matchedAt: d.createdAt.toISOString(),
        sentAt: (d.sentAt ?? (d.status === "sent" ? d.updatedAt : undefined))?.toISOString() ?? null,
    };
}

export type Recent = Pick<DeliveryDoc, "ruleId" | "channel" | "status" | "createdAt" | "attempts">;

const IDLE_AFTER_MS = 120_000;
const LABEL: Record<Vm, string> = { native: "Native", evm: "EVM", svm: "SVM" };
const CHANNELS: { channel: Channel; label: string }[] = [
    { channel: "telegram", label: "Telegram" },
    { channel: "webhook", label: "Webhook" },
    { channel: "email", label: "Email" },
];

export interface PipelineInput {
    now: number;
    enabled: Record<Vm, boolean>;
    stats: VmSnapshot[];
    rules: Rule[];
    recent: Recent[]; // this user's deliveries from the last 24h
    trace: DeliveryDoc[]; // newest first
}

export function buildPipeline(i: PipelineInput) {
    const sources = (["native", "evm", "svm"] as Vm[]).map((vm) => {
        const s = i.stats.find((x) => x.vm === vm) ?? { vm, height: 0, perMin: 0, lastAt: 0 };
        const status = !i.enabled[vm] ? "off" : s.lastAt > 0 && i.now - s.lastAt < IDLE_AFTER_MS ? "ok" : "idle";
        return { vm, label: LABEL[vm], status, height: s.height, perMin: s.perMin };
    });

    const matches = new Map<string, number>();
    for (const r of i.recent) matches.set(r.ruleId.toHexString(), (matches.get(r.ruleId.toHexString()) ?? 0) + 1);

    const destinations = CHANNELS.map(({ channel, label }) => {
        const mine = i.recent.filter((r) => r.channel === channel);
        const sent = mine.filter((r) => r.status === "sent").length;
        const failed = mine.filter((r) => r.status === "failed").length;
        const retrying = mine.filter((r) => r.status === "pending" && r.attempts > 0).length;
        const finished = sent + failed;
        const last = mine.reduce<number>((m, r) => Math.max(m, r.createdAt.getTime()), 0);
        return {
            channel,
            label,
            sent,
            failing: failed + retrying,
            successRate: finished > 0 ? Math.round((sent / finished) * 1000) / 10 : null,
            lastAt: last ? new Date(last).toISOString() : null,
        };
    });

    return {
        sources,
        ingestPerMin: sources.reduce((n, s) => n + s.perMin, 0),
        rules: i.rules.map((r) => ({ id: r._id.toHexString(), name: r.name, vm: r.vm, channel: r.channel, matches24h: matches.get(r._id.toHexString()) ?? 0 })),
        destinations,
        deliveries24h: i.recent.length,
        trace: i.trace.map(toDeliveryView),
    };
}