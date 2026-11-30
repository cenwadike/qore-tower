// A tiny local webhook receiver that checks the signature the same way your customers would.
//   npx tsx scripts/webhook-receiver.ts            (listens on :4000)
// Then in .env set ALLOW_PRIVATE_WEBHOOKS=true, restart, and create an alert with Webhook -> http://localhost:4000/hook
import "dotenv/config";
import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

const port = Number(process.env.RECEIVER_PORT ?? 4000);
const secret = process.env.WEBHOOK_SECRET ?? "change-me";

createServer((req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const ts = String(req.headers["x-qore-timestamp"] ?? "");
        const got = Buffer.from(String(req.headers["x-qore-signature"] ?? ""));
        const want = Buffer.from("sha256=" + createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex"));
        const signatureOk = got.length === want.length && timingSafeEqual(got, want);
        const fresh = Math.abs(Date.now() / 1000 - Number(ts)) < 300; // rejects replays older than 5 minutes

        console.log(`\n${new Date().toISOString()}  POST ${req.url}`);
        console.log(`  signature: ${signatureOk ? "VALID" : "INVALID (wrong WEBHOOK_SECRET?)"}   timestamp: ${fresh ? "fresh" : "STALE"}`);
        try { console.log(JSON.stringify(JSON.parse(body), null, 2).replace(/^/gm, "  ")); } catch { console.log("  (body is not JSON)", body.slice(0, 200)); }

        const ok = signatureOk && fresh;
        res.writeHead(ok ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify({ ok }));
    });
}).listen(port, () => console.log(`Webhook receiver on http://localhost:${port}/hook  (secret: ${secret === "change-me" ? "default 'change-me'" : "from WEBHOOK_SECRET"})`));