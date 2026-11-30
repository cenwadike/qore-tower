// Checks your Telegram bot token and sends one test message.
//   npx tsx scripts/telegram-test.ts            -> verifies the token only
//   npx tsx scripts/telegram-test.ts 123456789  -> also sends a message to that chat ID
import "dotenv/config";

const token = process.env.TELEGRAM_BOT_TOKEN;
const base = process.env.TELEGRAM_API_BASE ?? "https://api.telegram.org";
const chatId = process.argv[2];

if (!token) {
    console.error("TELEGRAM_BOT_TOKEN is not set in .env. Create a bot with @BotFather in Telegram and paste its token.");
    process.exit(1);
}

async function call(method: string, body?: unknown) {
    const res = await fetch(`${base}/bot${token}/${method}`, {
        method: body ? "POST" : "GET",
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    });
    return (await res.json()) as { ok: boolean; result?: any; description?: string };
}

const me = await call("getMe");
if (!me.ok) {
    console.error(`Token rejected by Telegram: ${me.description ?? "unknown error"}`);
    process.exit(1);
}
console.log(`Token OK. Bot is @${me.result.username}  ->  open https://t.me/${me.result.username} and press Start.`);

if (!chatId) process.exit(0);
const sent = await call("sendMessage", { chat_id: chatId, text: "Qore Alerts test message. If you can read this, Telegram delivery works." });
if (sent.ok) console.log(`Message sent to chat ${chatId}.`);
else {
    console.error(`Send failed: ${sent.description}`);
    if (/chat not found|can't initiate|blocked/i.test(sent.description ?? "")) console.error("Hint: open the bot in Telegram and press Start (or send /start) first, then use the chat ID it replies with.");
    process.exit(1);
}