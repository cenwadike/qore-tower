// Every Cosmos transaction pays its fee with a bank transfer that is emitted BEFORE the messages run:
//   transfer { sender: <fee payer>, recipient: <fee collector>, amount: <fee> }   (plus coin_spent / coin_received)
// Left in, that is the first "transfer" of every tx, so a transfer rule fires on the fee (e.g. 0.045 QOR to the fee
// collector) instead of the transfer the user actually made. Fee payments are plumbing, so they are removed here and
// rules only ever see what the transaction's messages did. Pure function: no network, no database.

const FEE_TYPES = new Set(["transfer", "coin_spent", "coin_received"]);

export function dropFeePayments<E extends { type: string; attrs: Record<string, string> }>(events: E[]): E[] {
    // Events emitted while a message runs carry msg_index; the fee payment, emitted by the ante handler, does not.
    if (events.some((e) => "msg_index" in e.attrs)) {
        return events.filter((e) => !(FEE_TYPES.has(e.type) && !("msg_index" in e.attrs)));
    }
    // Chains that do not tag events with msg_index: drop the first bank event of each kind that moves exactly the fee.
    const fee = events.find((e) => e.type === "tx" && e.attrs.fee)?.attrs.fee;
    if (!fee) return events;
    const dropped = new Set<string>();
    return events.filter((e) => {
        if (FEE_TYPES.has(e.type) && e.attrs.amount === fee && !dropped.has(e.type)) {
            dropped.add(e.type);
            return false;
        }
        return true;
    });
}
