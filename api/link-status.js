// Tells the app whether this device's code is already linked to a Telegram chat.
// Returns only true or false: no chat id, no name, nothing else.

function kvEnv() {
const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
return url && token ? { url: url.replace(/\/$/, ""), token: token } : null;
}

async function kvGet(key) {
const env = kvEnv();
if (!env) return null;
try {
const r = await fetch(env.url + "/get/" + encodeURIComponent(key), {
headers: { Authorization: "Bearer " + env.token }
});
const j = await r.json();
return j && j.result !== undefined && j.result !== null ? String(j.result) : null;
} catch (e) {
return null;
}
}

export default async function handler(req, res) {
try {
res.setHeader("Cache-Control", "no-store");
} catch (e) {}

const env = kvEnv();
const raw = String((req.query && req.query.code) || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
if (!env || raw.length < 4) return res.status(200).json({ linked: false, store: !!env });

const chatId = await kvGet("sos:link:" + raw);
return res.status(200).json({ linked: !!chatId, store: true });
}
