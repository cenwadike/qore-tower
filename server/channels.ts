import { createHmac } from "node:crypto";
import { UnrecoverableError } from "bullmq";
import nodemailer, { type Transporter } from "nodemailer";
import { config, log } from "./config";
import { describe, toEmailHtml, toTelegramHtml, toText } from "./format";
import type { Channel, DeliveryPayload } from "./types";

// ---------- Target validation (used when a rule is created) ----------

const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$)/i;

export function validateTarget(channel: Channel, target: string): string | null {
  if (channel === "telegram") return /^-?\d+$/.test(target) ? null : "Telegram chat ID must be a number";
  if (channel === "email") return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(target) ? null : "Not a valid email address";
  try {
    const u = new URL(target);
    if (u.protocol !== "https:" && !config.ALLOW_PRIVATE_WEBHOOKS) return "Webhook URL must use https";
    if (!config.ALLOW_PRIVATE_WEBHOOKS && PRIVATE_HOST.test(u.hostname)) return "Webhook URL must be a public address";
    return null;
  } catch {
    return "Not a valid URL";
  }
}

// ---------- Sending ----------

async function sendTelegram(chatId: string, p: DeliveryPayload) {
  if (!config.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not set");
  const view = describe(p);
  const post = async (body: Record<string, unknown>) => {
    const res = await fetch(`${config.TELEGRAM_API_BASE}/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, ...body }),
      signal: AbortSignal.timeout(10_000),
    });
    // Telegram answers {ok:false, description} on failure; trust that field as well as the HTTP status.
    const data = (await res.json().catch(() => null)) as { ok?: boolean; description?: string } | null;
    return { failed: !res.ok || data?.ok === false, status: res.status, description: (data?.description ?? "request failed").slice(0, 200) };
  };
  let r = await post({ text: toTelegramHtml(view), parse_mode: "HTML" });
  // A markup problem must not cost the user their alert: resend once as plain text.
  if (r.failed && r.status === 400 && /parse|entit/i.test(r.description)) r = await post({ text: toText(view) });
  if (r.failed) throw new Error(`Telegram ${r.status}: ${r.description}`);
}

// ---------- Email ----------
// Provider order: Brevo API (BREVO_API_KEY) -> SMTP (SMTP_HOST) -> Resend (RESEND_API_KEY).

/**
 * Brevo transactional API. How answers are handled:
 *  - 2xx: sent.
 *  - 400 whose text names the recipient (and not the sender): this address will never work, so we throw an
 *    UnrecoverableError and the queue does not retry.
 *  - everything else (429, 5xx, network, and also 401/403/402 or a bad sender, which need a human): normal error,
 *    the queue retries with backoff, and the message ends up on the failed delivery so you can see why.
 * Note: the API has no idempotency key, so a timeout AFTER Brevo accepted a message can lead to a duplicate on retry.
 */
async function sendBrevo(to: string, subject: string, text: string, html: string) {
  let res: Response;
  try {
    res = await fetch(config.BREVO_API_URL, {
      method: "POST",
      headers: { "api-key": config.BREVO_API_KEY!, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        sender: { name: config.EMAIL_FROM_NAME, email: config.EMAIL_FROM },
        to: [{ email: to }],
        subject,
        htmlContent: html,
        textContent: text,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new Error(`Brevo request failed: ${(e as Error).message}`);
  }
  const body = await res.text().catch(() => ""); // an unreadable body must not turn an accepted message into a retry
  let parsed: { message?: string; messageId?: string } = {};
  try { parsed = JSON.parse(body); } catch { /* not JSON */ }

  if (res.ok) {
    log("email accepted by Brevo, messageId:", parsed.messageId ?? "-");
    return;
  }
  const msg = (parsed.message ?? body).trim();
  const detail = `Brevo HTTP ${res.status}: ${msg.slice(0, 300)}`;
  const m = msg.toLowerCase();
  if (res.status === 400 && m.includes("recipient") && !m.includes("sender")) throw new UnrecoverableError(detail);
  throw new Error(detail);
}

let smtpTransport: Transporter | null = null;
function smtp(): Transporter {
  return (smtpTransport ??= nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_PORT === 465, // 465 = TLS from the start, 587 = upgrades with STARTTLS
    auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASS ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  }));
}

let warnedLogo = false;
function warnLogoOnce() {
  if (warnedLogo) return;
  warnedLogo = true;
  log("PUBLIC_URL is not set: emails use the built-in logo. Set it to your public https address to show the full logo image.");
}

async function sendEmail(to: string, p: DeliveryPayload) {
  const view = describe(p);
  const subject = view.subject;
  const text = toText(view);
  // The logo must come from a public URL the recipient's mail client can reach (set PUBLIC_URL, e.g. https://tower.example.com).
  const base = process.env.PUBLIC_URL?.trim().replace(/\/+$/, "");
  if (!base) warnLogoOnce();
  const html = toEmailHtml(view, base && /^https?:\/\//.test(base) ? `${base}/email-logo.png` : undefined);

  if (config.BREVO_API_KEY) return sendBrevo(to, subject, text, html);

  if (config.SMTP_HOST) {
    await smtp().sendMail({ from: config.EMAIL_FROM, to, subject, text, html: html });
    return;
  }
  if (!config.RESEND_API_KEY) throw new Error("No email provider configured: set BREVO_API_KEY (or SMTP_HOST, or RESEND_API_KEY)");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.RESEND_API_KEY}` },
    body: JSON.stringify({ from: config.EMAIL_FROM, to: [to], subject, text, html: html }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Email ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

async function sendWebhook(url: string, p: DeliveryPayload) {
  const body = JSON.stringify(p);
  const ts = Math.floor(Date.now() / 1000).toString();
  const sig = createHmac("sha256", config.WEBHOOK_SECRET).update(`${ts}.${body}`).digest("hex");
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Qore-Timestamp": ts, "X-Qore-Signature": `sha256=${sig}` },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Webhook responded ${res.status}`);
}

export async function send(channel: Channel, target: string, payload: DeliveryPayload) {
  if (channel === "telegram") return sendTelegram(target, payload);
  if (channel === "email") return sendEmail(target, payload);
  return sendWebhook(target, payload);
}

// ---------- Telegram helper: reply to /start with the user's chat ID ----------

export function startTelegramHelper() {
  const token = config.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  let offset = 0;
  const api = (m: string) => `${config.TELEGRAM_API_BASE}/bot${token}/${m}`;
  const loop = async () => {
    try {
      const res = await fetch(`${api("getUpdates")}?timeout=25&offset=${offset}`, { signal: AbortSignal.timeout(35_000) });
      const data = (await res.json()) as { result?: { update_id: number; message?: { chat: { id: number }; text?: string } }[] };
      for (const u of data.result ?? []) {
        offset = u.update_id + 1;
        const m = u.message;
        if (m?.text?.startsWith("/start")) {
          await fetch(api("sendMessage"), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: m.chat.id, text: `Your chat ID is ${m.chat.id}. Paste it into Qore Tower when you create a rule.` }),
          });
        }
      }
    } catch (e) {
      log("telegram helper error:", (e as Error).message);
      await new Promise((r) => setTimeout(r, 5000));
    }
    setImmediate(loop);
  };
  loop();
  log("Telegram /start helper running");
}

// ---------- What the Channels page shows (never includes secrets) ----------

export function channelStatus() {
  const provider = config.BREVO_API_KEY ? "Brevo" : config.SMTP_HOST ? "SMTP" : config.RESEND_API_KEY ? "Resend" : null;
  return {
    telegram: { ready: !!config.TELEGRAM_BOT_TOKEN },
    email: { ready: provider !== null, provider, from: provider ? config.EMAIL_FROM : null },
    webhook: { ready: true, signing: "HMAC-SHA256", headers: ["X-Qore-Timestamp", "X-Qore-Signature"] },
  };
}