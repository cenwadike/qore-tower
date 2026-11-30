import { test } from "node:test";
import assert from "node:assert/strict";
import { ObjectId } from "mongodb";
import { encodeAbiParameters, encodeEventTopics, parseAbiItem, type AbiEvent } from "viem";
import { buildIndex, dedupeKey, eventTopic0, findIdenticalRule, ruleFingerprint, isWatchedBy, matchEvm, matchNative, matchRule, matchSvm, rulesForEvent } from "../server/match";
import type { EvmEvent, NativeEvent, Rule, SvmEvent } from "../server/types";

// ---------- native ----------
const nativeEv: NativeEvent = {
  vm: "native", id: "native-AB", height: 10, txHash: "AB",
  events: [
    { type: "message", attrs: { action: "/cosmos.bank.v1beta1.MsgSend", sender: "qor1abc" } },
    { type: "transfer", attrs: { sender: "qor1abc", recipient: "qor1xyz", amount: "25000000uqor" } },
  ],
};

test("native: event type only", () => {
  assert.ok(matchNative({ eventType: "transfer", conditions: [] }, nativeEv));
  assert.equal(matchNative({ eventType: "delegate", conditions: [] }, nativeEv), null);
});
test("native: eq and gte conditions on the same event", () => {
  const spec = {
    eventType: "transfer", conditions: [
      { field: "recipient", op: "eq" as const, value: "QOR1XYZ" },
      { field: "amount", op: "gte" as const, value: "10000000" },
    ]
  };
  assert.ok(matchNative(spec, nativeEv));
  spec.conditions[1].value = "30000000";
  assert.equal(matchNative(spec, nativeEv), null);
});
test("native: condition on a field from a different event does not match", () => {
  // 'action' lives on the message event, not on transfer
  assert.equal(matchNative({ eventType: "transfer", conditions: [{ field: "action", op: "eq", value: "x" }] }, nativeEv), null);
});

// ---------- evm ----------
const transfer = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)") as AbiEvent;
const CONTRACT = "0x7a3F5d0e1111111111111111111111111111c91B";
const FROM = "0x91dd000000000000000000000000000000000044";
const TO = "0x12c4000000000000000000000000000000000ab0";

function evmLog(value: bigint, address = CONTRACT): EvmEvent {
  const topics = encodeEventTopics({ abi: [transfer], eventName: "Transfer", args: { from: FROM, to: TO } });
  return {
    vm: "evm", id: "evm-0x1-0", height: 5, txHash: "0x1", logIndex: 0,
    address: address.toLowerCase(), topics: topics as unknown as string[],
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  };
}
const sig = "Transfer(address indexed from, address indexed to, uint256 value)";

test("evm: decodes and matches with threshold", () => {
  const spec = { address: CONTRACT, event: sig, conditions: [{ field: "value", op: "gte" as const, value: "10000" }] };
  const hit = matchEvm(spec, evmLog(12500n));
  assert.ok(hit);
  assert.equal(hit!.value, "12500");
  assert.equal(matchEvm(spec, evmLog(9999n)), null);
});
test("evm: address filter on an indexed arg is case-insensitive", () => {
  const spec = { address: CONTRACT, event: sig, conditions: [{ field: "to", op: "eq" as const, value: TO.toUpperCase().replace("0X", "0x") }] };
  assert.ok(matchEvm(spec, evmLog(1n)));
});
test("evm: other contract and other event do not match", () => {
  const spec = { address: CONTRACT, event: sig, conditions: [] };
  assert.equal(matchEvm(spec, evmLog(1n, "0x0000000000000000000000000000000000000001")), null);
  const approval = "Approval(address indexed owner, address indexed spender, uint256 value)";
  assert.equal(matchEvm({ address: CONTRACT, event: approval, conditions: [] }, evmLog(1n)), null);
});

// ---------- svm ----------
const svmEv: SvmEvent = {
  vm: "svm", id: "svm-sig", height: 1, txHash: "sig", failed: false,
  logs: ["Program 9xQeFh2k invoke [1]", "Program log: Instruction: Swap", "Program 9xQeFh2k success"],
};
test("svm: program id and text", () => {
  assert.ok(matchSvm({ programId: "9xQeFh2k" }, svmEv));
  assert.ok(matchSvm({ contains: "Swap" }, svmEv));
  assert.equal(matchSvm({ programId: "other" }, svmEv), null);
  assert.equal(matchSvm({ programId: "9xQeFh2k" }, { ...svmEv, failed: true }), null);
});

// ---------- dispatch ----------
test("matchRule never crosses VMs", () => {
  const rule = {
    _id: new ObjectId(), userId: "u", name: "n", channel: "webhook", target: "https://x.test", createdAt: new Date(),
    vm: "svm", spec: { contains: "Swap" }
  } as Rule;
  assert.ok(matchRule(rule, svmEv));
  assert.equal(matchRule(rule, nativeEv), null);
});


// ---------- address-based rules ----------
const mkRule = (vm: string, spec: unknown, id = new ObjectId()) =>
  ({ _id: id, userId: "u", name: "n", channel: "webhook", target: "https://x.test", createdAt: new Date(), vm, spec }) as unknown as Rule;

const sendEv: NativeEvent = {
  vm: "native", id: "native-S", height: 3, txHash: "S",
  events: [
    { type: "transfer", attrs: { sender: "qor1alice", recipient: "qor1bob", amount: "5uqor" }, values: ["qor1alice", "qor1bob", "5uqor"] },
    { type: "delegate", attrs: { validator: "qorvaloper1v", delegator: "qor1carol" } },
  ],
};

test("native: involving address matches sender or recipient", () => {
  assert.ok(matchNative({ eventType: "transfer", address: "qor1alice", conditions: [] }, sendEv));
  assert.ok(matchNative({ eventType: "transfer", address: "QOR1BOB", conditions: [] }, sendEv));
  assert.equal(matchNative({ eventType: "transfer", address: "qor1carol", conditions: [] }, sendEv), null);
});
test("native: address only (any event type) finds activity of that address", () => {
  const hit = matchNative({ address: "qor1carol", conditions: [] }, sendEv);
  assert.ok(hit);
  assert.equal(hit!.event, "delegate");
  assert.equal(matchNative({ address: "qor1nobody", conditions: [] }, sendEv), null);
});
test("native: address must be in the SAME event as the event type", () => {
  // carol only appears in the delegate event, not in transfer
  assert.equal(matchNative({ eventType: "transfer", address: "qor1carol", conditions: [] }, sendEv), null);
});
test("native: address works when only attrs are present (events without a values list)", () => {
  const ev: NativeEvent = { vm: "native", id: "native-X", height: 1, txHash: "X", events: [{ type: "transfer", attrs: { recipient: "qor1bob" } }] };
  assert.ok(matchNative({ address: "qor1bob", conditions: [] }, ev));
});

test("evm: involving matches either side of a Transfer, and rejects others", () => {
  const base = { address: CONTRACT, event: sig, conditions: [] };
  assert.ok(matchEvm({ ...base, involves: FROM }, evmLog(1n)));
  assert.ok(matchEvm({ ...base, involves: TO }, evmLog(1n)));
  assert.equal(matchEvm({ ...base, involves: "0x0000000000000000000000000000000000000009" }, evmLog(1n)), null);
});
test("evm: no contract address matches the event on any contract", () => {
  const spec = { event: sig, involves: TO, conditions: [] };
  assert.ok(matchEvm(spec, evmLog(7n, "0x0000000000000000000000000000000000000abc")));
  assert.ok(matchEvm(spec, evmLog(7n, CONTRACT)));
});

test("index: contract rules by address, contract-less rules by topic0", () => {
  const byContract = mkRule("evm", { address: CONTRACT, event: sig, conditions: [] });
  const anyContract = mkRule("evm", { event: sig, involves: TO, conditions: [] });
  const nat = mkRule("native", { eventType: "transfer", conditions: [] });
  const ix = buildIndex([byContract, anyContract, nat]);

  assert.equal(eventTopic0(sig), evmLog(1n).topics[0].toLowerCase());
  assert.equal(rulesForEvent(ix, evmLog(1n)).length, 2); // both apply to the watched contract
  assert.equal(rulesForEvent(ix, evmLog(1n, "0x0000000000000000000000000000000000000abc")).length, 1); // only the contract-less one
  assert.equal(rulesForEvent(ix, nativeEv).length, 1);
  assert.equal(isWatchedBy(ix, evmLog(1n, "0x0000000000000000000000000000000000000abc")), true);
  assert.equal(isWatchedBy(buildIndex([byContract]), evmLog(1n, "0x0000000000000000000000000000000000000abc")), false);
});


// ---------- identical rules ----------
const nativeRule = (over: Record<string, unknown> = {}, userId = "u1") =>
  ({ ...mkRule("native", { eventType: "transfer", address: "qor1abc", conditions: [] }), userId, channel: "email", target: "me@x.org", ...over }) as Rule;

test("fingerprint: same rule written differently is identical", () => {
  const a = nativeRule();
  const b = nativeRule({ target: " ME@X.ORG ", spec: { eventType: " transfer ", address: "QOR1ABC", conditions: [] } });
  assert.equal(ruleFingerprint(a), ruleFingerprint(b));
  const c1 = nativeRule({ spec: { eventType: "transfer", conditions: [{ field: "amount", op: "gte", value: "5" }, { field: "sender", op: "eq", value: "Q" }] } });
  const c2 = nativeRule({ spec: { eventType: "transfer", conditions: [{ field: "sender", op: "eq", value: "q" }, { field: "amount", op: "gte", value: "5" }] } });
  assert.equal(ruleFingerprint(c1), ruleFingerprint(c2)); // condition order and case of eq values do not matter
});
test("fingerprint: a different target, channel or spec is a different rule", () => {
  const a = nativeRule();
  assert.notEqual(ruleFingerprint(a), ruleFingerprint(nativeRule({ target: "other@x.org" })));
  assert.notEqual(ruleFingerprint(a), ruleFingerprint(nativeRule({ channel: "webhook" })));
  assert.notEqual(ruleFingerprint(a), ruleFingerprint(nativeRule({ spec: { eventType: "delegate", address: "qor1abc", conditions: [] } })));
  assert.notEqual(ruleFingerprint(nativeRule({ channel: "webhook", target: "https://x.test/Hook" })), ruleFingerprint(nativeRule({ channel: "webhook", target: "https://x.test/hook" }))); // webhook paths are case-sensitive
});
test("evm fingerprint ignores signature whitespace", () => {
  const e = (event: string) => ({ ...mkRule("evm", { event, conditions: [] }), channel: "email", target: "a@b.co" }) as Rule;
  assert.equal(ruleFingerprint(e("Transfer(address indexed from,  address indexed to, uint256 value)")), ruleFingerprint(e("Transfer(address indexed from, address indexed to, uint256 value)")));
});
test("findIdenticalRule refuses a duplicate and allows a new rule", () => {
  const existing = [nativeRule({ name: "first" })];
  const dup = findIdenticalRule(existing, { vm: "native", channel: "email", target: "me@x.org", spec: { eventType: "transfer", address: "qor1abc", conditions: [] } });
  assert.equal(dup?.name, "first");
  assert.equal(findIdenticalRule(existing, { vm: "native", channel: "telegram", target: "123", spec: { eventType: "transfer", address: "qor1abc", conditions: [] } }), undefined);
});
test("dedupeKey: identical rules share a key per event, different users and events do not", () => {
  const r1 = nativeRule(), r2 = nativeRule(); // two identical rules, different ids
  assert.notEqual(String(r1._id), String(r2._id));
  assert.equal(dedupeKey(r1, nativeEv), dedupeKey(r2, nativeEv));
  assert.notEqual(dedupeKey(r1, nativeEv), dedupeKey(r1, { ...nativeEv, id: "native-other" }));
  assert.notEqual(dedupeKey(r1, nativeEv), dedupeKey(nativeRule({}, "u2"), nativeEv));
});