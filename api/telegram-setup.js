// One call that prepares the bot for per-user linking:
// reads the bot username (for the t.me link) and points the webhook at this deployment.
// The webhook host comes from Vercel's own environment, never from the request.

const TELEGRAM_API = "https://api.telegram.org";

function kvReady() {
const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
return !!(url && token);
}

export default async function handler(req, res) {
try {
res.setHeader("Cache-Control", "no-store");
} catch (e) {}

const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (!token) return res.status(200).json({ ok: false, reason: "no_token" });

let username = "";
let webhook = "";
try {
const me = await fetch(TELEGRAM_API + "/bot" + token + "/getMe").then(function (r) { return r.json(); });
if (me && me.ok && me.result) username = me.result.username || "";
} catch (e) {}

const host = String(
process.env.VERCEL_PROJECT_PRODUCTION_URL ||
process.env.VERCEL_URL ||
"sos-global-main.vercel.app"
).trim();

if (host) {
webhook = "https://" + host + "/api/telegram-webhook";
const body = { url: webhook, allowed_updates: ["message"] };
const secret = process.env.TELEGRAM_WEBHOOK_SECRET || "";
if (secret) body.secret_token = secret;
try {
const j = await fetch(TELEGRAM_API + "/bot" + token + "/setWebhook", {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify(body)
}).then(function (r) { return r.json(); });
if (!j || j.ok !== true) webhook = "";
} catch (e) {
webhook = "";
}
}

return res.status(200).json({ ok: !!username, username: username, webhook: webhook, store: kvReady() });
}
