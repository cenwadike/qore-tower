import { z } from "zod";

const flag = (def: boolean) =>
  z.enum(["true", "false"]).default(def ? "true" : "false").transform((v) => v === "true");

const schema = z
  .object({
    PORT: z.coerce.number().default(3001),
    MONGO_URL: z.string().default("mongodb://localhost:27017"),
    MONGO_DB: z.string().default("qore_alerts"),
    REDIS_URL: z.string().default("redis://localhost:6379"),
    AUTH_DISABLED: flag(false),
    AUTH0_DOMAIN: z.string().optional(),
    AUTH0_AUDIENCE: z.string().optional(),
    AUTH0_CLIENT_ID: z.string().optional(),
    QORE_RPC_URL: z.string().default("https://rpc-testnet.qore.host"),
    QORE_EVM_WS_URL: z.string().default("wss://evm-ws-testnet.qore.host"),
    QORE_SVM_RPC_URL: z.string().optional(),
    QORE_SVM_WS_URL: z.string().optional(),
    ENABLE_NATIVE: flag(true),
    ENABLE_EVM: flag(true),
    ENABLE_SVM: flag(false),
    TELEGRAM_BOT_TOKEN: z.string().optional(),
    TELEGRAM_API_BASE: z.string().default("https://api.telegram.org"),
    BREVO_API_KEY: z.string().optional(),
    BREVO_API_URL: z.string().default("https://api.brevo.com/v3/smtp/email"),
    RESEND_API_KEY: z.string().optional(),
    SMTP_HOST: z.string().optional(),
    SMTP_PORT: z.coerce.number().default(587),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    EMAIL_FROM: z.string().default("alerts@example.com"),
    EMAIL_FROM_NAME: z.string().default("Qore Alerts"),
    WEBHOOK_SECRET: z.string().default("change-me"),
    ALLOW_PRIVATE_WEBHOOKS: flag(false),
    DEV_ENDPOINTS: flag(false),
    DEBUG_EVENTS: flag(false),
  })
  .superRefine((v, ctx) => {
    if (!v.AUTH_DISABLED && (!v.AUTH0_DOMAIN || !v.AUTH0_AUDIENCE || !v.AUTH0_CLIENT_ID)) {
      ctx.addIssue({ code: "custom", message: "AUTH0_DOMAIN, AUTH0_AUDIENCE and AUTH0_CLIENT_ID are required unless AUTH_DISABLED=true" });
    }
    if (v.BREVO_API_KEY && v.EMAIL_FROM === "alerts@example.com") {
      ctx.addIssue({ code: "custom", message: "With BREVO_API_KEY set, EMAIL_FROM must be a sender you verified in Brevo" });
    }
    if (v.ENABLE_SVM && !v.QORE_SVM_RPC_URL) {
      ctx.addIssue({ code: "custom", message: "QORE_SVM_RPC_URL is required when ENABLE_SVM=true" });
    }
  });

// Treat empty strings in .env as unset
const raw = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ""));
const parsed = schema.safeParse(raw);
if (!parsed.success) {
  console.error("Invalid environment:\n" + parsed.error.issues.map((i) => ` - ${i.message}`).join("\n"));
  process.exit(1);
}

export const config = parsed.data;
export const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);