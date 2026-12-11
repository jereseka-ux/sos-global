// Telegram webhook. Refuses every request unless the shared secret header matches the
// configured secret, and refuses everything when no secret is configured at all.
//
// The only thing it does: consume a one-use pairing code (binding that chat to the identity
// the code was issued for) and unbind on /stop.

import crypto from "node:crypto";

const TELEGRAM_API = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";

const RATE_LIMIT = 10;         // messages per chat per 10 minutes
const RATE_WINDOW_S = 600;

function kvEnv() {
const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
return url && token ? { url: url.replace(/\/$/, ""), token: token } : null;
}

async function kvGet(key) {
const env = kvEnv();
if (!env) return null;
try {
const r = await fetch(env.url + "/get/" + encodeURIComponent(key), { headers: { Authorization: "Bearer " + env.token } });
const j = await r.json();
return j && j.result !== undefined && j.result !== null ? String(j.result) : null;
} catch (e) {
return null;
}
}

async function kvPost(path) {
const env = kvEnv();
if (!env) return null;
try {
const r = await fetch(env.url + path, { method: "POST", headers: { Authorization: "Bearer " + env.token } });
const j = await r.json();
return j ? j.result : null;
} catch (e) {
return null;
}
}

async function kvSet(key, value, ttlSeconds) {
const env = kvEnv();
if (!env) return false;
try {
const r = await fetch(env.url + "/set/" + encodeURIComponent(key) + "/" + encodeURIComponent(value) + (ttlSeconds ? "?EX=" + Math.round(ttlSeconds) : ""), { method: "POST", headers: { Authorization: "Bearer " + env.token } });
const j = await r.json();
return !!(j && j.result === "OK");
} catch (e) {
return false;
}
}

async function kvDel(key) {
return await kvPost("/del/" + encodeURIComponent(key));
}

function sameSecret(got, want) {
const a = Buffer.from(String(got || ""), "utf8");
const b = Buffer.from(String(want || ""), "utf8");
if (a.length !== b.length || a.length === 0) return false;
try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

async function reply(chatId, text) {
const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (!token) return;
try {
await fetch(TELEGRAM_API + "/bot" + token + "/sendMessage", {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify({ chat_id: String(chatId), text: text })
});
} catch (e) {}
}

export default async function handler(req, res) {
try { res.setHeader("Cache-Control", "no-store"); } catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ ok: false, reason: "method_not_allowed" });
}

const secret = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");
if (!secret) {
// Fail closed: with no secret configured the endpoint accepts nothing.
return res.status(403).json({ ok: false, reason: "no_secret_configured" });
}

const got = req.headers && (req.headers["x-telegram-bot-api-secret-token"] || req.headers["X-Telegram-Bot-Api-Secret-Token"]);
if (!sameSecret(got, secret)) {
return res.status(401).json({ ok: false, reason: "bad_secret" });
}

let update = req.body;
if (typeof update === "string") {
try { update = JSON.parse(update); } catch (e) { update = null; }
}
if (!update || typeof update !== "object") {
return res.status(200).json({ ok: true });
}

const msg = update.message || update.edited_message;
if (!msg || !msg.chat || msg.chat.id === undefined) {
return res.status(200).json({ ok: true });
}

const chatId = String(msg.chat.id);
const text = String(msg.text || "").trim();

if (!kvEnv()) {
return res.status(200).json({ ok: true, note: "no_store" });
}

const bucket = Math.floor(Date.now() / (RATE_WINDOW_S * 1000));
const rlKey = "sos:rl:tg:" + chatId + ":" + bucket;
const hits = Number(await kvPost("/incr/" + encodeURIComponent(rlKey)));
if (Number.isFinite(hits)) {
if (hits === 1) await kvPost("/expire/" + encodeURIComponent(rlKey) + "/" + (RATE_WINDOW_S * 2));
if (hits > RATE_LIMIT) {
return res.status(200).json({ ok: true, note: "rate_limited" });
}
}

const lower = text.toLowerCase();

if (lower.startsWith("/stop")) {
const uid = await kvGet("sos:chat:" + chatId + ":uid");
if (uid) {
await kvDel("sos:uid:" + uid + ":chat");
await kvDel("sos:chat:" + chatId + ":uid");
}
await reply(chatId, "تم إلغاء الربط. مش هتوصلك رسائل من التطبيق تاني.");
return res.status(200).json({ ok: true, unbound: true });
}

if (lower.startsWith("/start")) {
const code = (text.split(/\s+/)[1] || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
if (!code) {
await reply(chatId, "افتح التطبيق، اضغط «اربط تيليجرام»، وبعدين ابعت الكود اللي هيظهرلك هنا.");
return res.status(200).json({ ok: true, note: "no_code" });
}

const uid = await kvGet("sos:pair:" + code);
if (!uid) {
await reply(chatId, "الكود مش صحيح أو انتهت صلاحيته. اعمل كود جديد من التطبيق.");
return res.status(200).json({ ok: true, bound: false, reason: "bad_code" });
}

// The code must still be the newest one issued for that identity.
const current = await kvGet("sos:uid:" + uid + ":pair");
if (!current || current !== code) {
await reply(chatId, "الكود ده اتلغى. اعمل كود جديد من التطبيق.");
return res.status(200).json({ ok: true, bound: false, reason: "stale_code" });
}

// One use only: burn the code before binding.
await kvDel("sos:pair:" + code);
await kvDel("sos:uid:" + uid + ":pair");

const oldChat = await kvGet("sos:uid:" + uid + ":chat");
if (oldChat && oldChat !== chatId) await kvDel("sos:chat:" + oldChat + ":uid");

await kvSet("sos:uid:" + uid + ":chat", chatId, 0);
await kvSet("sos:chat:" + chatId + ":uid", uid, 0);

await reply(chatId, "تم الربط ✅ من دلوقتي رسائل الطوارئ بتاعتك هتوصلك هنا لوحدك.");
return res.status(200).json({ ok: true, bound: true });
}

return res.status(200).json({ ok: true });
}
