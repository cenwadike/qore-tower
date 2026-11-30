// Turns a matched chain event into an alert a person can read at a glance.
// Pure functions: no network, no database. Telegram and email use this; webhooks keep sending the raw payload.
import type { DeliveryPayload } from "./types";

export interface AlertView {
    kind: string; // "transfer", "delegate", ...
    title: string; // "Transfer"
    headline: string; // "25 QOR sent from qor1abcd…ef12ab to qor1…"
    rows: [label: string, value: string][]; // full values, already labelled
    network: string; // "Native"
    block: number;
    txHash: string;
    rule: string;
    txUrl?: string; // explorer page for this transaction, when we know where it lives
    subject: string;
}

const NETWORK: Record<string, string> = { native: "Native", evm: "EVM", svm: "SVM" };

const TITLES: Record<string, string> = {
    transfer: "Transfer",
    delegate: "Delegation",
    unbond: "Undelegation",
    redelegate: "Redelegation",
    withdraw_rewards: "Rewards withdrawn",
    proposal_vote: "Governance vote",
    approval: "Approval",
};

// Rule names are built by the UI ("Transfers to or from qor1…", "delegate events for qor1…"), so the words in them
// tell us what the rule is about even when the event data does not say.
const RULE_HINTS: [RegExp, string][] = [
    [/redelegat/, "redelegate"],
    [/undelegat|unbond/, "unbond"],
    [/delegat/, "delegate"],
    [/reward/, "withdraw_rewards"],
    [/vote/, "proposal_vote"],
    [/transfer/, "transfer"],
    [/approval/, "approval"],
];

// Plumbing that means nothing to a person reading an alert.
const NOISE = new Set(["msg_index", "tx_index", "log_index", "index", "action", "module", "authz_msg_index", "fee", "fee_payer", "acc_seq", "signature"]);

// Explorer page for a native transaction. Only linked when the hash really is a 64-character hex hash.
const EXPLORER_TX = "https://dashboard.qorechain.io/explorer/tx/";

const MAX_UINT256 = "115792089237316195423570985008687907853269984665640564039457584007913129639935";

// ---------- small helpers ----------

const clip = (v: string, n = 120) => (v.length > n ? v.slice(0, n - 3) + "..." : v);
export const shortAddr = (a: string) => (a.length > 18 ? a.slice(0, 8) + "…" + a.slice(-6) : a);
const group = (n: string) => n.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const LABELS: Record<string, string> = { programid: "Program ID", program_id: "Program ID", txhash: "Tx hash" };
const humanize = (k: string) => {
    if (LABELS[k.toLowerCase()]) return LABELS[k.toLowerCase()];
    const t = k.replace(/[_-]+/g, " ").trim();
    return t.charAt(0).toUpperCase() + t.slice(1);
};
const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function lowerKeys(summary: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(summary ?? {})) {
        const val = String(v ?? "").trim();
        if (val) out[k.toLowerCase()] = val;
    }
    return out;
}
function pick(s: Record<string, string>, ...keys: string[]): string | undefined {
    for (const k of keys) if (s[k]) return s[k];
    return undefined;
}

/** Digits to a decimal string without floating point: ("25000000", 6) -> "25". */
function units(digits: string, decimals: number): string {
    const v = digits.padStart(decimals + 1, "0");
    const whole = v.slice(0, v.length - decimals);
    const frac = v.slice(v.length - decimals).replace(/0+$/, "").slice(0, 6);
    return group(whole) + (frac ? "." + frac : "");
}

/** "25000000uqor" -> "25 QOR". Other micro-denoms get the same treatment; unknown ones stay as they are. */
export function fmtAmount(raw: string): string {
    return raw
        .split(",")
        .map((part) => {
            const t = part.trim();
            if (t === MAX_UINT256) return "unlimited";
            const m = /^(\d+)([a-z][a-z0-9/]*)$/i.exec(t);
            if (m) {
                const denom = m[2].toLowerCase();
                if (denom === "aqor") return units(m[1], 18) + " QOR";
                if (denom.length > 1 && denom.startsWith("u")) return units(m[1], 6) + " " + denom.slice(1).toUpperCase();
                return group(m[1]) + " " + m[2];
            }
            return /^\d+$/.test(t) ? group(t) : t;
        })
        .join(", ");
}

/**
 * The UI names rules like "Transfers to or from qor1wj…d67s" (first 6 and last 4 characters of the address).
 * Match that back to the full address in the event, so the alert mentions only the address the rule is about.
 */
function watched(rule: string, s: Record<string, string>): string | undefined {
    const parts = [...rule.matchAll(/([0-9A-Za-z]{4,10})(?:…|\.\.\.)([0-9A-Za-z]{4,10})/g)].map((m) => [m[1].toLowerCase(), m[2].toLowerCase()]);
    if (parts.length === 0) return undefined;
    for (const v of Object.values(s)) {
        const x = v.toLowerCase();
        if (x.length >= 20 && parts.some(([a, b]) => x.startsWith(a) && x.endsWith(b))) return v;
    }
    return undefined;
}

function kindOf(s: Record<string, string>, rule: string): string {
    const norm = (x: string) => x.split("(")[0].trim().toLowerCase().replace(/[\s-]+/g, "_");
    const explicit = pick(s, "event", "event_type", "eventtype", "type");
    if (explicit && TITLES[norm(explicit)]) return norm(explicit);
    const r = rule.toLowerCase();
    for (const [re, kind] of RULE_HINTS) if (re.test(r)) return kind;
    if (s.delegator && s.validator) return "delegate";
    if ((s.sender || s.from) && (s.recipient || s.to)) return "transfer";
    if (s.owner && s.spender) return "approval";
    if (s.voter && s.proposal_id) return "proposal_vote";
    return explicit ? norm(explicit) : "event";
}

type Body = { headline: string; rows: [string, string][] };

function describeKind(kind: string, s: Record<string, string>, vm: string, w?: string): Body | null {
    const amount = pick(s, "amount", "value");
    const formatted = amount ? fmtAmount(amount) : undefined;
    // EVM token amounts are raw integers and the token's decimals are not in the event, so they stay out of the sentence.
    const rawEvm = vm === "evm" && !!amount && /^\d+$/.test(amount) && formatted !== "unlimited";
    const a = rawEvm ? undefined : formatted;
    const amountLabel = rawEvm ? "Amount (raw units)" : "Amount";
    const rows: [string, string][] = [];
    const add = (label: string, v: string | undefined, f: (x: string) => string = (x) => x) => { if (v) rows.push([label, f(v)]); };
    // Only the address the rule is about is named in the headline; the rows below carry everyone involved.
    const is = (x?: string) => !!w && !!x && x === w;

    if (kind === "transfer") {
        const from = pick(s, "sender", "from");
        const to = pick(s, "recipient", "to", "receiver");
        if (!from && !to) return null;
        add("From", from); add("To", to); add(amountLabel, amount, fmtAmount);
        if (vm === "evm") add("Contract", pick(s, "contract", "contract_address", "address"));
        const head = a ? `${a} sent` : "Transfer";
        const where = is(from) ? ` from ${shortAddr(from!)}` : is(to) ? ` to ${shortAddr(to!)}` : "";
        return { headline: where ? head + where : a ? `${a} transferred` : "Transfer detected", rows };
    }
    if (kind === "delegate" || kind === "unbond" || kind === "withdraw_rewards") {
        const d = pick(s, "delegator");
        const v = pick(s, "validator");
        if (!d && !v) return null;
        add("Delegator", d); add("Validator", v); add(amountLabel, amount, fmtAmount);
        const verb = kind === "delegate" ? "delegated" : kind === "unbond" ? "undelegated" : "in rewards withdrawn";
        const noun = kind === "delegate" ? "Delegation" : kind === "unbond" ? "Undelegation" : "Rewards withdrawn";
        const head = a ? `${a} ${verb}` : noun;
        const where = is(d) ? ` by ${shortAddr(d!)}` : is(v) ? `${kind === "delegate" ? " to" : " from"} validator ${shortAddr(v!)}` : "";
        return { headline: where || a ? head + where : `${noun} detected`, rows };
    }
    if (kind === "redelegate") {
        const d = pick(s, "delegator");
        const src = pick(s, "source_validator", "validator_src_address");
        const dst = pick(s, "destination_validator", "validator_dst_address");
        if (!src && !dst) return null;
        add("Delegator", d); add("From validator", src); add("To validator", dst); add(amountLabel, amount, fmtAmount);
        const head = a ? `${a} redelegated` : "Redelegation";
        const where = is(d) ? ` by ${shortAddr(d!)}` : is(src) ? ` from validator ${shortAddr(src!)}` : is(dst) ? ` to validator ${shortAddr(dst!)}` : "";
        return { headline: where || a ? head + where : "Redelegation detected", rows };
    }
    if (kind === "proposal_vote") {
        const voter = pick(s, "voter");
        const id = pick(s, "proposal_id");
        if (!id) return null;
        const option = pick(s, "option")?.replace(/^vote_option_/i, "").replace(/_/g, " ").toLowerCase();
        add("Voter", voter); add("Proposal", "#" + id); add("Vote", option);
        const head = `${option ? option.charAt(0).toUpperCase() + option.slice(1) + " vote" : "Vote"} on proposal #${id}`;
        return { headline: is(voter) ? `${head} by ${shortAddr(voter!)}` : head, rows };
    }
    if (kind === "approval") {
        const owner = pick(s, "owner");
        const spender = pick(s, "spender");
        if (!owner && !spender) return null;
        add("Owner", owner); add("Spender", spender); add(amountLabel, amount, fmtAmount);
        if (vm === "evm") add("Contract", pick(s, "contract", "contract_address", "address"));
        const head = formatted === "unlimited" ? "Unlimited spending approved" : a ? `Approval to spend ${a}` : "Approval granted";
        const where = is(owner) ? ` by ${shortAddr(owner!)}` : is(spender) ? ` for ${shortAddr(spender!)}` : "";
        return { headline: head + where, rows };
    }
    return null;
}

// ---------- public API ----------

export function describe(p: DeliveryPayload): AlertView {
    const s = lowerKeys(p.summary);
    const kind = kindOf(s, p.rule);
    const title = TITLES[kind] ?? (kind === "event" ? `${NETWORK[p.vm] ?? p.vm} event` : humanize(kind));
    let body = describeKind(kind, s, p.vm, watched(p.rule, s));
    if (!body) {
        // Unknown event: show what the chain gave us, minus plumbing, capped so the alert stays readable.
        const rows = Object.entries(s)
            .filter(([k]) => !NOISE.has(k) && !k.startsWith("_"))
            .slice(0, 6)
            .map(([k, v]): [string, string] => [humanize(k), clip(v)]);
        body = { headline: `${title} detected`, rows };
    }
    return {
        kind,
        title,
        headline: body.headline,
        rows: body.rows.map(([k, v]) => [k, clip(v)] as [string, string]),
        network: NETWORK[p.vm] ?? String(p.vm),
        block: p.height,
        txHash: p.txHash,
        rule: p.rule,
        txUrl: p.vm === "native" && /^[0-9a-f]{64}$/i.test(p.txHash) ? EXPLORER_TX + p.txHash : undefined,
        subject: clip(`[Qore Tower] ${body.headline}`, 90),
    };
}

const blockText = (n: number) => (Number.isFinite(n) && n > 0 ? n.toLocaleString("en-US") : "-");

/** Plain text: email fallback, and Telegram if HTML is ever refused. */
export function toText(v: AlertView): string {
    const w = Math.max(8, ...v.rows.map(([k]) => k.length));
    const line = (k: string, x: string) => `${k.padEnd(w)}  ${x}`;
    return [
        `ALERT · ${v.title} · ${v.network}`,
        v.headline,
        "",
        ...v.rows.map(([k, x]) => line(k, x)),
        "",
        line("Block", blockText(v.block)),
        line("Tx", v.txHash),
        ...(v.txUrl ? [line("Explorer", v.txUrl)] : []),
        line("Rule", v.rule),
    ].join("\n");
}

/** Telegram HTML (parse_mode HTML). Every value is escaped: chain data and rule names are user-controlled. */
export function toTelegramHtml(v: AlertView): string {
    return [
        `🔔 <b>${esc(v.title)}</b> · ${esc(v.network)}`,
        esc(v.headline),
        "",
        ...v.rows.map(([k, x]) => `${esc(k)}: <code>${esc(x)}</code>`),
        "",
        `Block ${esc(blockText(v.block))} · Rule: ${esc(v.rule)}`,
        `Tx <code>${esc(v.txHash)}</code>`,
        ...(v.txUrl ? [`<a href="${esc(v.txUrl)}">View in explorer</a>`] : []),
    ].join("\n");
}

/** Logo built from table cells and borders: shows in every mail client, with no image to load or block. */
const MARK =
    `<table role="presentation" cellpadding="0" cellspacing="0" style="width:32px;height:32px;background:#16203F;border-radius:8px"><tr><td align="center" valign="middle" style="padding:0">` +
    `<div style="width:11px;height:11px;margin:0 auto;background:#22D3EE;border-radius:50%;font-size:0;line-height:0"><div style="width:4px;height:4px;margin:0 auto;position:relative;top:3.5px;background:#0A0F1F;border-radius:50%"></div></div>` +
    `<div style="width:3px;height:0;margin:2px auto 0;border-left:4px solid transparent;border-right:4px solid transparent;border-bottom:10px solid #C9D6F2;font-size:0;line-height:0"></div>` +
    `<div style="width:14px;height:2px;margin:0 auto;background:#8FA3CC;font-size:0;line-height:0"></div>` +
    `</td></tr></table>`;

/**
 * Email HTML. Table layout with inline styles so it holds up in Gmail and Outlook. Every value is escaped.
 * logoUrl: public https URL of a PNG of the logo (mail clients do not render SVG). Without it the header is text only.
 */
export function toEmailHtml(v: AlertView, logoUrl?: string): string {
    const font = "system-ui,-apple-system,'Segoe UI',Roboto,Arial,sans-serif";
    const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
    const rows = v.rows
        .map(
            ([k, x]) =>
                `<tr><td style="padding:7px 16px 7px 0;color:#6B7280;font-size:12px;text-transform:uppercase;letter-spacing:.06em;vertical-align:top;white-space:nowrap">${esc(k)}</td>` +
                `<td style="padding:7px 0;font-family:${mono};font-size:13px;color:#0A0F1F;word-break:break-all">${esc(x)}</td></tr>`,
        )
        .join("");
    const brand = logoUrl
        ? `<table role="presentation" cellpadding="0" cellspacing="0"><tr>` +
        `<td style="padding-right:10px"><img src="${esc(logoUrl)}" width="32" height="32" alt="Qore Tower" style="display:block;border:0;border-radius:8px"></td>` +
        `<td style="color:#22D3EE;font-size:12px;font-weight:700;letter-spacing:.14em">QORE TOWER</td></tr></table>`
        : `<table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="padding-right:10px">${MARK}</td>` +
        `<td style="color:#22D3EE;font-size:12px;font-weight:700;letter-spacing:.14em">QORE TOWER</td></tr></table>`;
    return (
        `<div style="background:#F4F6FA;padding:24px 12px;font-family:${font}">` +
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#FFFFFF;border:1px solid #E3E5EA;border-radius:12px;border-collapse:separate;overflow:hidden">` +
        `<tr><td style="background:#0A0F1F;padding:12px 22px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>` +
        `<td style="color:#22D3EE;font-size:12px;font-weight:700;letter-spacing:.14em">${brand}</td>` +
        `<td align="right" style="color:#9FB0D0;font-size:12px;font-weight:600;letter-spacing:.08em">${esc(v.network.toUpperCase())}</td>` +
        `</tr></table></td></tr>` +
        `<tr><td style="padding:22px;border-left:4px solid #22D3EE">` +
        `<div style="color:#0891B2;font-size:11px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;margin:0 0 8px">Alert · ${esc(v.title)}</div>` +
        `<div style="color:#0A0F1F;font-size:19px;line-height:1.35;font-weight:700;margin:0 0 16px">${esc(v.headline)}</div>` +
        (rows ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #EEF0F3">${rows}</table>` : "") +
        (v.txUrl ? `<a href="${esc(v.txUrl)}" style="display:inline-block;margin-top:16px;padding:10px 18px;background:#0A0F1F;color:#22D3EE;border-radius:8px;font-size:13px;font-weight:600;text-decoration:none">View in explorer →</a>` : "") +
        `</td></tr>` +
        `<tr><td style="padding:14px 22px;background:#F8F9FB;border-top:1px solid #EEF0F3;font-size:12px;line-height:1.7;color:#6B7280">` +
        `Block <span style="font-family:${mono};color:#0A0F1F">${esc(blockText(v.block))}</span><br>` +
        `Tx ${v.txUrl ? `<a href="${esc(v.txUrl)}" style="font-family:${mono};color:#0891B2;text-decoration:none;word-break:break-all">${esc(v.txHash)}</a>` : `<span style="font-family:${mono};color:#0A0F1F;word-break:break-all">${esc(v.txHash)}</span>`}<br>` +
        `Rule ${esc(v.rule)}` +
        `</td></tr></table></div>`
    );
}