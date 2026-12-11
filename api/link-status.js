// Tells the signed-in identity whether its own chat is linked. No code, no chat id.

const PI_API = process.env.PI_API_BASE || "https://api.minepi.com";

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
return { uid: uid };
} catch (e) {
return null;
}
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
return res.status(200).json({ ok: false, linked: false, reason: "store_unavailable" });
}

const chatId = await kvGet("sos:uid:" + who.uid + ":chat");
return res.status(200).json({ ok: true, linked: !!chatId });
}
