// Starts a one-use, expiring pairing code for the caller's verified Pi identity.
// The code is the only thing the browser sees. The chat is bound on the Telegram side,
// to the identity this code was issued for.

import crypto from "node:crypto";

const PI_API = process.env.PI_API_BASE || "https://api.minepi.com";

const CODE_TTL_S = 600;        // 10 minutes
const RATE_LIMIT = 5;          // codes per identity per 10 minutes
const RATE_WINDOW_S = 600;

function kvEnv() {
const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
return url && token ? { url: url.replace(/\/$/, ""), token: token } : null;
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

async function verifyIdentity(req) {
const header = String(req.headers && (req.headers.authorization || req.headers.Authorization) || "");
const m = header.match(/^Bearer\s+([A-Za-z0-9._\-]{10,4096})$/);
if (!m) return null;
try {
const r = await fetch(PI_API + "/v2/me", { headers: { Authorization: "Bearer " + m[1] } });
if (!r.ok) return null;
const me = await r.json();
if (!me || typeof me !== "object") return null;
const uid = typeof me.uid === "string" ? me.uid : (typeof me.user && typeof me.user.uid === "string" ? me.user.uid : "");
if (!uid) return null;
const username = typeof me.username === "string" ? me.username : (me.user && typeof me.user.username === "string" ? me.user.username : "");
return { uid: uid, username: username };
} catch (e) {
return null;
}
}

// No 0/O/1/I/L: this gets read off a screen and typed into Telegram.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function newCode() {
const bytes = crypto.randomBytes(8);
let out = "";
for (let i = 0; i < 8; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
return out;
}

export default async function handler(req, res) {
try { res.setHeader("Cache-Control", "no-store"); } catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ ok: false, reason: "method_not_allowed" });
}

const who = await verifyIdentity(req);
if (!who) {
return res.status(401).json({ ok: false, reason: "no_identity" });
}

if (!kvEnv()) {
return res.status(200).json({ ok: false, reason: "store_unavailable" });
}

const bucket = Math.floor(Date.now() / (RATE_WINDOW_S * 1000));
const rlKey = "sos:rl:pair:" + who.uid + ":" + bucket;
const hits = Number(await kvPost("/incr/" + encodeURIComponent(rlKey)));
if (!Number.isFinite(hits)) {
return res.status(200).json({ ok: false, reason: "store_unavailable" });
}
if (hits === 1) await kvPost("/expire/" + encodeURIComponent(rlKey) + "/" + (RATE_WINDOW_S * 2));
if (hits > RATE_LIMIT) {
return res.status(200).json({ ok: false, reason: "rate_limited" });
}

const code = newCode();
const savedPair = await kvSet("sos:pair:" + code, who.uid, CODE_TTL_S);
const savedOwn = await kvSet("sos:uid:" + who.uid + ":pair", code, CODE_TTL_S);
if (!savedPair || !savedOwn) {
return res.status(200).json({ ok: false, reason: "store_unavailable" });
}

const bot = String(process.env.TELEGRAM_BOT_USERNAME || "").replace(/^@/, "");
return res.status(200).json({
ok: true,
code: code,
expires_in: CODE_TTL_S,
bot: bot || null,
deep_link: bot ? "https://t.me/" + bot + "?start=" + code : null
});
}
