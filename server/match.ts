// Pure matching logic: one event + one rule -> a summary (match) or null (no match).
// No I/O in this file, so it is easy to unit test.
import { createHash } from "node:crypto";
import { decodeEventLog, parseAbiItem, toEventSelector, type AbiEvent, type Hex } from "viem";
import type { ChainEvent, Condition, EvmEvent, EvmSpec, NativeEvent, NativeSpec, Rule, SvmEvent, SvmSpec } from "./types";

export type Summary = Record<string, string>;

/** Leading integer of a string: "10000uqor" -> 10000n, "12500" -> 12500n, "abc" -> null */
function leadingInt(s: string): bigint | null {
  const m = /^-?\d+/.exec(s.trim());
  return m ? BigInt(m[0]) : null;
}

function conditionHolds(c: Condition, actual: string | undefined): boolean {
  if (actual === undefined) return false;
  if (c.op === "eq") return actual.toLowerCase() === c.value.toLowerCase();
  const a = leadingInt(actual);
  const b = leadingInt(c.value);
  return a !== null && b !== null && a >= b;
}

// ---------- Native ----------

export function matchNative(spec: NativeSpec, ev: NativeEvent): Summary | null {
  const who = spec.address?.toLowerCase();
  for (const e of ev.events) {
    if (spec.eventType && e.type !== spec.eventType) continue;
    // "Involving" = the address appears as any attribute value of the event (sender, recipient, delegator...)
    const values = e.values ?? Object.values(e.attrs);
    if (who && !values.some((v) => v.toLowerCase() === who)) continue;
    if (spec.conditions.every((c) => conditionHolds(c, e.attrs[c.field]))) {
      return { event: e.type, ...e.attrs };
    }
  }
  return null;
}

// ---------- EVM ----------

const abiCache = new Map<string, AbiEvent>();
function abiFor(signature: string): AbiEvent {
  let item = abiCache.get(signature);
  if (!item) {
    item = parseAbiItem(`event ${signature}` as never) as unknown as AbiEvent;
    abiCache.set(signature, item);
  }
  return item;
}

/** keccak topic0 of an event signature, lowercase hex. Used to index rules that have no contract address. */
export function eventTopic0(signature: string): string {
  return toEventSelector(abiFor(signature)).toLowerCase();
}

export function matchEvm(spec: EvmSpec, ev: EvmEvent): Summary | null {
  if (spec.address && ev.address.toLowerCase() !== spec.address.toLowerCase()) return null;
  let decoded: { eventName?: string; args?: unknown };
  try {
    decoded = decodeEventLog({
      abi: [abiFor(spec.event)],
      data: ev.data as Hex,
      topics: ev.topics as [Hex, ...Hex[]],
    }) as { eventName?: string; args?: unknown };
  } catch {
    return null; // different event, or undecodable
  }
  const raw = decoded.args ?? {};
  const args: Record<string, string> = {};
  if (Array.isArray(raw)) raw.forEach((v, i) => (args[String(i)] = String(v)));
  else for (const [k, v] of Object.entries(raw as Record<string, unknown>)) args[k] = String(v);

  if (spec.involves) {
    const who = spec.involves.toLowerCase();
    if (!Object.values(args).some((v) => v.toLowerCase() === who)) return null;
  }
  if (!spec.conditions.every((c) => conditionHolds(c, args[c.field]))) return null;
  return { event: decoded.eventName ?? "event", contract: ev.address, ...args };
}

// ---------- SVM ----------

export function matchSvm(spec: SvmSpec, ev: SvmEvent): Summary | null {
  if (ev.failed) return null;
  if (spec.programId && !ev.logs.some((l) => l.startsWith(`Program ${spec.programId} `))) return null;
  if (spec.contains && !ev.logs.some((l) => l.includes(spec.contains!))) return null;
  return {
    ...(spec.programId ? { program: spec.programId } : {}),
    ...(spec.contains ? { text: spec.contains } : {}),
  };
}

export function matchRule(rule: Rule, ev: ChainEvent): Summary | null {
  if (rule.vm === "native" && ev.vm === "native") return matchNative(rule.spec, ev);
  if (rule.vm === "evm" && ev.vm === "evm") return matchEvm(rule.spec, ev);
  if (rule.vm === "svm" && ev.vm === "svm") return matchSvm(rule.spec, ev);
  return null;
}

// ---------- Rule index (so each event only meets rules that could match it) ----------

export interface RuleIndex {
  native: Rule[];
  svm: Rule[];
  evmByAddress: Map<string, Rule[]>; // rules tied to one contract
  evmByTopic: Map<string, Rule[]>; // rules for "this event on any contract", keyed by topic0
}

export function buildIndex(all: Rule[]): RuleIndex {
  const ix: RuleIndex = { native: [], svm: [], evmByAddress: new Map(), evmByTopic: new Map() };
  const add = (m: Map<string, Rule[]>, k: string, r: Rule) => m.set(k, [...(m.get(k) ?? []), r]);
  for (const r of all) {
    if (r.vm === "native") ix.native.push(r);
    else if (r.vm === "svm") ix.svm.push(r);
    else if (r.spec.address) add(ix.evmByAddress, r.spec.address.toLowerCase(), r);
    else add(ix.evmByTopic, eventTopic0(r.spec.event), r);
  }
  return ix;
}

export function rulesForEvent(ix: RuleIndex, ev: ChainEvent): Rule[] {
  if (ev.vm === "native") return ix.native;
  if (ev.vm === "svm") return ix.svm;
  const byAddr = ix.evmByAddress.get(ev.address);
  const byTopic = ix.evmByTopic.get((ev.topics[0] ?? "").toLowerCase());
  if (byAddr && byTopic) return [...byAddr, ...byTopic];
  return byAddr ?? byTopic ?? [];
}

export function isWatchedBy(ix: RuleIndex, ev: ChainEvent): boolean {
  if (ev.vm === "svm") {
    return ix.svm.some((r) => r.vm === "svm" && (!r.spec.programId || ev.logs.some((l) => l.startsWith(`Program ${r.spec.programId} `))));
  }
  return rulesForEvent(ix, ev).length > 0;
}

// ---------- Identical rules ----------
// Two rules with the same fingerprint do exactly the same thing for the same destination.
// Used to refuse duplicates at creation and to stop existing duplicates from notifying twice.

type RuleLike = { vm: string; channel: string; target: string; spec: unknown };
const fpCache = new WeakMap<object, string>();
const clean = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export function ruleFingerprint(r: RuleLike): string {
  const cached = fpCache.get(r);
  if (cached) return cached;
  const s = (r.spec ?? {}) as Record<string, unknown>;
  const conds = ((s.conditions as Condition[] | undefined) ?? [])
    .map((c) => `${clean(c.field)}|${c.op}|${clean(c.value).toLowerCase()}`)
    .sort();
  let spec: unknown[];
  if (r.vm === "native") spec = [clean(s.eventType), clean(s.address).toLowerCase(), conds];
  else if (r.vm === "evm") spec = [clean(s.address).toLowerCase(), clean(s.involves).toLowerCase(), clean(s.event).replace(/\s+/g, " "), conds];
  else spec = [clean(s.programId), clean(s.contains)];
  const target = r.channel === "email" ? clean(r.target).toLowerCase() : clean(r.target); // webhook paths are case-sensitive
  const fp = createHash("sha256").update(JSON.stringify([r.vm, r.channel, target, spec])).digest("hex");
  fpCache.set(r, fp);
  return fp;
}

export function findIdenticalRule(existing: Rule[], candidate: RuleLike): Rule | undefined {
  const fp = ruleFingerprint(candidate);
  return existing.find((e) => ruleFingerprint(e) === fp);
}

/** Redis key that makes identical rules (same owner) share one delivery per event. */
export function dedupeKey(rule: Rule, ev: ChainEvent): string {
  return `dedupe:${rule.userId}:${ruleFingerprint(rule)}:${ev.id}`;
}