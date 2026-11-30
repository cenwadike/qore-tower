import { z } from "zod";
import { ObjectId } from "mongodb";
import { parseAbiItem } from "viem";

// ---------- Rule specs (what the user asks for) ----------

export const conditionSchema = z.object({
  field: z.string().min(1).max(64),
  op: z.enum(["eq", "gte"]),
  value: z.string().min(1).max(128),
});
export type Condition = z.infer<typeof conditionSchema>;

export const nativeSpec = z
  .object({
    eventType: z.string().min(1).max(64).optional(), // e.g. "transfer"; empty = any event
    address: z.string().min(1).max(128).optional(), // matches if this address appears in the event
    conditions: z.array(conditionSchema).max(3).default([]),
  })
  .refine((s) => s.eventType || s.address, "Set an event type or an address");
export const evmSpec = z.object({
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Not a valid 0x address").optional(), // contract; empty = any contract
  involves: z.string().regex(/^0x[0-9a-fA-F]{40}$/, "Not a valid 0x address").optional(), // any address argument equals this
  // e.g. "Transfer(address indexed from, address indexed to, uint256 value)"
  event: z
    .string()
    .min(3)
    .max(300)
    .refine((s) => {
      try {
        parseAbiItem(`event ${s}` as never);
        return true;
      } catch {
        return false;
      }
    }, "Not a valid Solidity event signature"),
  conditions: z.array(conditionSchema).max(3).default([]),
});
export const svmSpec = z
  .object({
    programId: z.string().max(64).optional(),
    contains: z.string().max(128).optional(),
  })
  .refine((s) => s.programId || s.contains, "Set a program ID or some text to look for");

export type NativeSpec = z.infer<typeof nativeSpec>;
export type EvmSpec = z.infer<typeof evmSpec>;
export type SvmSpec = z.infer<typeof svmSpec>;

export const channelSchema = z.enum(["telegram", "email", "webhook"]);
export type Channel = z.infer<typeof channelSchema>;

const base = z.object({
  name: z.string().min(1).max(120),
  channel: channelSchema,
  target: z.string().min(1).max(500),
});

export const createRuleSchema = z.discriminatedUnion("vm", [
  base.extend({ vm: z.literal("native"), spec: nativeSpec }),
  base.extend({ vm: z.literal("evm"), spec: evmSpec }),
  base.extend({ vm: z.literal("svm"), spec: svmSpec }),
]);
export type CreateRule = z.infer<typeof createRuleSchema>;

type RuleBase = { _id: ObjectId; userId: string; name: string; channel: Channel; target: string; createdAt: Date };
export type Rule =
  | (RuleBase & { vm: "native"; spec: NativeSpec })
  | (RuleBase & { vm: "evm"; spec: EvmSpec })
  | (RuleBase & { vm: "svm"; spec: SvmSpec });

export type Vm = "native" | "evm" | "svm";

// ---------- Normalized chain events (what listeners produce) ----------
// ids use "-" not ":" because BullMQ job ids cannot contain colons.

export interface NativeEvent {
  vm: "native";
  id: string;
  height: number;
  txHash: string;
  receivedAt?: number; // ms epoch, set by the listener
  events: { type: string; attrs: Record<string, string>; values?: string[] }[];
}
export interface EvmEvent {
  vm: "evm";
  id: string;
  height: number;
  txHash: string;
  logIndex: number;
  receivedAt?: number;
  address: string; // lowercased
  topics: string[];
  data: string;
}
export interface SvmEvent {
  vm: "svm";
  id: string;
  height: number; // slot
  txHash: string; // signature
  receivedAt?: number;
  logs: string[];
  failed: boolean;
}
export type ChainEvent = NativeEvent | EvmEvent | SvmEvent;

// ---------- Deliveries ----------

export interface DeliveryPayload {
  rule: string;
  vm: string;
  txHash: string;
  height: number;
  summary: Record<string, string>;
}
export const MAX_ATTEMPTS = 3;

export interface DeliveryAttempt {
  at: Date;
  ms: number;
  ok: boolean;
  error?: string;
}

export interface DeliveryDoc {
  _id: ObjectId;
  userId: string;
  ruleId: ObjectId;
  ruleName: string;
  channel: Channel;
  target: string;
  eventId: string;
  status: "pending" | "sent" | "failed";
  attempts: number;
  lastError?: string;
  payload: DeliveryPayload;
  receivedAt?: Date; // when the listener saw the chain event
  sentAt?: Date; // when the provider accepted it
  log?: DeliveryAttempt[];
  createdAt: Date; // when a rule matched
  updatedAt: Date;
}

// ---------- API keys ----------

export interface ApiKeyDoc {
  _id: ObjectId;
  userId: string;
  name: string;
  hash: string; // sha256 of the key; the key itself is never stored
  prefix: string;
  createdAt: Date;
  lastUsedAt?: Date;
}