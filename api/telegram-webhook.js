// Telegram webhook for SOS Global.
// A user opens the bot, sends /start <code> (the code shown in the app), and this
// stores the link between that code and that Telegram chat. Alerts then go to
// that chat only. Nothing else is stored: no name, no location, no history.

const TELEGRAM_API = "https://api.telegram.org";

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

async function kvSet(key, value) {
const env = kvEnv();
if (!env) return false;
try {
const r = await fetch(env.url + "/set/" + encodeURIComponent(key) + "/" + encodeURIComponent(value), {
method: "POST",
headers: { Authorization: "Bearer " + env.token }
});
const j = await r.json();
return !!(j && j.result === "OK");
} catch (e) {
return false;
}
}

async function kvDel(key) {
const env = kvEnv();
if (!env) return false;
try {
const r = await fetch(env.url + "/del/" + encodeURIComponent(key), {
method: "POST",
headers: { Authorization: "Bearer " + env.token }
});
const j = await r.json();
return !!(j && (j.result === 1 || j.result === 0));
} catch (e) {
return false;
}
}

export default async function handler(req, res) {
try {
res.setHeader("Cache-Control", "no-store");
} catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ ok: false, reason: "method_not_allowed" });
}

const secret = process.env.TELEGRAM_WEBHOOK_SECRET || "";
if (secret && String(req.headers["x-telegram-bot-api-secret-token"] || "") !== secret) {
return res.status(200).json({ ok: true });
}

const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (!token) return res.status(200).json({ ok: true });

let update = req.body;
if (typeof update === "string") {
try { update = JSON.parse(update); } catch (e) { update = {}; }
}

const msg = update && (update.message || update.edited_message);
if (!msg || !msg.chat || msg.chat.id === undefined || msg.chat.id === null) {
return res.status(200).json({ ok: true });
}

const chatId = String(msg.chat.id);
const text = typeof msg.text === "string" ? msg.text.trim() : "";

async function reply(t) {
try {
await fetch(TELEGRAM_API + "/bot" + token + "/sendMessage", {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify({ chat_id: chatId, text: t })
});
} catch (e) {}
}

if (/^\/stop\b/.test(text)) {
const old = await kvGet("sos:chat:" + chatId);
if (old) await kvDel("sos:link:" + old);
await kvDel("sos:chat:" + chatId);
await reply("تم إلغاء الربط. مش هيوصلك أي رسالة من التطبيق تاني.");
return res.status(200).json({ ok: true });
}

const start = text.match(/^\/start(?:\s+(\S+))?/);
if (!start) {
await reply("افتح تطبيق SOS Global، واضغط «اربط تيليجرام»، وبعدها ابعت الكود اللي هيظهرلك هنا.");
return res.status(200).json({ ok: true });
}

const code = (start[1] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
if (code.length < 4 || code.length > 32) {
await reply("ابعت الكود اللي ظهرلك في التطبيق بعد كلمة start، كده:\n/start ABC123");
return res.status(200).json({ ok: true });
}

const saved = await kvSet("sos:link:" + code, chatId);
if (!saved) {
await reply("الربط مش متاح دلوقتي. جرّب تاني بعد شوية.");
return res.status(200).json({ ok: true });
}

await kvSet("sos:chat:" + chatId, code);
await reply("تم الربط ✅ رسائل الطوارئ بتاعتك هتوصل هنا لوحدك، ومش هتوصل لحد تاني.");
return res.status(200).json({ ok: true });
}
