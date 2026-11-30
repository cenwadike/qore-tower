import { test } from "node:test";
import assert from "node:assert/strict";

// config.ts reads the environment once when it is first imported, so set it first.
Object.assign(process.env, { AUTH_DISABLED: "true", BREVO_API_KEY: "xkeysib-test", EMAIL_FROM: "alerts@mydomain.test", TELEGRAM_BOT_TOKEN: "" });
const { channelStatus } = await import("../server/channels");

test("channel status reports what is configured and never leaks a secret", () => {
    const s = channelStatus();
    assert.equal(s.email.provider, "Brevo");
    assert.equal(s.email.ready, true);
    assert.equal(s.email.from, "alerts@mydomain.test");
    assert.equal(s.telegram.ready, false); // empty token counts as not set
    assert.equal(s.webhook.signing, "HMAC-SHA256");
    assert.ok(!JSON.stringify(s).includes("xkeysib"));
});