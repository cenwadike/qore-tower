// In-memory event-rate tracker: events per minute and last block height per VM.
// Fed by the listeners, read by the Pipeline view. Lives in this process only.
import type { Vm } from "./types";

const VMS: Vm[] = ["native", "evm", "svm"];

interface Bucket { stamps: number[]; counts: number[]; height: number; lastAt: number }
const state: Record<Vm, Bucket> = {
    native: { stamps: new Array(60).fill(0), counts: new Array(60).fill(0), height: 0, lastAt: 0 },
    evm: { stamps: new Array(60).fill(0), counts: new Array(60).fill(0), height: 0, lastAt: 0 },
    svm: { stamps: new Array(60).fill(0), counts: new Array(60).fill(0), height: 0, lastAt: 0 },
};

export function recordEvent(vm: Vm, height: number, now = Date.now()) {
    const b = state[vm];
    const sec = Math.floor(now / 1000);
    const i = sec % 60;
    if (b.stamps[i] !== sec) { b.stamps[i] = sec; b.counts[i] = 0; } // slot belongs to an older minute: reuse it
    b.counts[i]++;
    b.lastAt = now;
    if (height > b.height) b.height = height;
}

export interface VmSnapshot { vm: Vm; height: number; perMin: number; lastAt: number }

export function snapshot(now = Date.now()): VmSnapshot[] {
    const sec = Math.floor(now / 1000);
    return VMS.map((vm) => {
        const b = state[vm];
        let perMin = 0;
        for (let i = 0; i < 60; i++) if (b.stamps[i] > sec - 60 && b.stamps[i] <= sec) perMin += b.counts[i];
        return { vm, height: b.height, perMin, lastAt: b.lastAt };
    });
}

/** For tests. */
export function resetStats() {
    for (const vm of VMS) state[vm] = { stamps: new Array(60).fill(0), counts: new Array(60).fill(0), height: 0, lastAt: 0 };
}