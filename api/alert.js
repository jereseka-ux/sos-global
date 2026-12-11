// SOS Global alert relay, fail-closed build.
//
// Rules this file follows:
// - The caller must prove a Pi identity server side (GET /v2/me with their access token).
// - The message goes to the Telegram chat that this identity paired with itself, and nowhere else.
//   There is no shared group, no fallback recipient and no "send to the owner" path.
// - If anything is missing (identity, store, pairing, config, delivery switch, Telegram), the
//   response says sent:false with a reason, and nothing is delivered.
// - Coordinates are validated here. The map link is built from those validated numbers.
//   No external place lookup is made, ever.
// - Per-user rate limit and a short dedup window.

const PI_API = process.env.PI_API_BASE || "https://api.minepi.com";
const TELEGRAM_API = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";

// One deployment sends. A deployment with no bot token of its own relays the call to the
// canonical one and returns its answer untouched, so the app on either domain shows the
// true outcome. A relayed request is marked so it can never bounce back.
const CANONICAL_ALERT_URL = process.env.ALERT_FORWARD_URL || "https://sos-global.vercel.app";
const FORWARD_MARKER = "x-sos-relayed";

const RATE_LIMIT = 6;          // alerts per user per minute
const RATE_WINDOW_S = 60;
const DEDUP_WINDOW_S = 20;     // identical alert inside this window is not sent twice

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

// Three answers, because "the key already exists" and "the store did not answer"
// are different facts and must not be reported to the user as the same thing.
// The command is sent as a command list: the query form `?NX=true&EX=20` is rejected by
// this store with "ERR syntax error", and a dedup check that always fails blocks every alert.
async function kvSetNXResult(key, value, ttlSeconds) {
const env = kvEnv();
if (!env) return "error";
try {
const r = await fetch(env.url + "/", {
method: "POST",
headers: { Authorization: "Bearer " + env.token, "Content-Type": "application/json" },
body: JSON.stringify(["SET", key, value, "EX", String(Math.round(ttlSeconds)), "NX"])
});
if (!r.ok) return "error";
const j = await r.json();
if (!j || typeof j !== "object" || j.error) return "error";
return j.result === "OK" ? "ok" : "exists";
} catch (e) {
return "error";
}
}

// Remembers the last outcome so an operator can read why a send was refused.
// No token, no chat id, and only a short prefix of the identity.
async function recordOutcome(reason, stage, uid) {
try {
const env = kvEnv();
if (!env) return;
const val = JSON.stringify({
 ts: Date.now(),
 reason: String(reason || ""),
 stage: String(stage || ""),
 uid: uid ? String(uid).slice(0, 6) : ""
});
await fetch(env.url + "/set/sos%3Alast%3Aalert/" + encodeURIComponent(val) + "?EX=86400", { method: "POST", headers: { Authorization: "Bearer " + env.token } });
} catch (e) {}
}

function cleanBidi(str) {
return String(str).replace(/[\u200e\u200f\u061c]/g, "").trim();
}

function fmtTime(ts) {
const n = Number(ts);
const d = new Date(Number.isFinite(n) && n > 0 ? n : Date.now());
try {
const date = new Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo", day: "numeric", month: "long", year: "numeric" }).format(d);
const time = new Intl.DateTimeFormat("ar-EG", { timeZone: "Africa/Cairo", hour: "numeric", minute: "2-digit" }).format(d);
return cleanBidi(date + "، " + time);
} catch (e) {
return d.toISOString();
}
}

function viaLabel(via) {
switch (String(via || "")) {
case "voice":
return "كلمة السر بالصوت";
case "shake":
return "هزة الموبايل";
case "longpress":
case "button":
return "دوسة طويلة على الزرار";
case "tap":
return "دوسة عادية على الزرار";
default:
return "من التطبيق";
}
}

// -90..90 / -180..180, numbers only, no strings that look like numbers.
function validCoords(lat, lng) {
if (typeof lat !== "number" || typeof lng !== "number") return null;
if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
if (lat === 0 && lng === 0) return null;
return { lat: lat, lng: lng };
}

function mapLink(lat, lng) {
return "https://www.google.com/maps/search/?api=1&query=" + lat.toFixed(6) + "," + lng.toFixed(6);
}

// Age of the fix in whole minutes, or null when the timestamp is missing or not believable.
function fixAgeMinutes(body) {
const fixTs = Number(body.fixTs);
if (!Number.isFinite(fixTs) || fixTs <= 0) return null;
const ageMs = Date.now() - fixTs;
if (ageMs < -120000) return null;
return Math.max(0, Math.round(ageMs / 60000));
}

function ageLabel(mins) {
if (mins === null || !Number.isFinite(mins)) return "";
if (mins < 1) return "من أقل من دقيقة";
if (mins === 1) return "من دقيقة";
if (mins < 60) return "من " + mins + " دقايق";
const hours = Math.round(mins / 60);
if (hours < 24) return hours === 1 ? "من ساعة" : "من " + hours + " ساعات";
const days = Math.round(hours / 24);
return days === 1 ? "من يوم" : "من " + days + " أيام";
}

function buildText(body, who) {
const loud = String(body.mode) === "loud";
const isTest = body.test === true;
const isUpdate = body.update === true;
const isSafe = body.safe === true;
const isCancel = body.cancel === true;
const lines = [];
lines.push("🚨 SOS Global");
if (isCancel) {
lines.push("دوسة بالغلط، كل حاجة تمام");
} else if (isSafe) {
lines.push("أنا بخير");
} else if (isTest) {
lines.push("رسالة تجربة، التطبيق شغال.");
} else if (isUpdate) {
lines.push("تحديث موقع أثناء الإنذار");
} else {
lines.push(loud ? "إنذار بصوت عال" : "استغاثة صامتة");
}
if (!isTest && !isUpdate && !isSafe && !isCancel) lines.push("الطريقة: " + viaLabel(body.via));
lines.push("المستخدم: " + (who ? "@" + who : "حساب Pi موثّق"));

if (!isCancel) {
const coords = validCoords(body.lat, body.lng);
if (coords) {
const ageMin = fixAgeMinutes(body);
const asLastKnown = isSafe || (ageMin !== null && ageMin >= 2);
const point = coords.lat.toFixed(6) + ", " + coords.lng.toFixed(6);
if (asLastKnown) {
lines.push("آخر مكان معروف: " + point + (ageMin !== null ? "، " + ageLabel(ageMin) : "، عمر القراءة مش معروف"));
} else {
lines.push("الإحداثيات: " + point + (ageMin === null ? "، عمر القراءة مش معروف" : ""));
}
const acc = Number(body.accuracy);
if (Number.isFinite(acc) && acc > 0) lines.push("الدقة: " + Math.round(acc) + " متر");
lines.push("الخريطة: " + mapLink(coords.lat, coords.lng));
} else {
lines.push("الإحداثيات: لسه مش متحددة");
}
}

lines.push("الوقت: " + fmtTime(body.ts));
return lines.join("\n");
}

function shouldForward(req) {
const headers = req.headers || {};
if (String(process.env.TELEGRAM_BOT_TOKEN || "")) return false;
const marked = headers[FORWARD_MARKER] || headers["X-Sos-Relayed"] || "";
if (String(marked) === "1") return false;
return /^https:\/\/[^\s]+$/.test(String(CANONICAL_ALERT_URL || ""));
}

async function forwardAlert(req, res, body) {
const base = String(CANONICAL_ALERT_URL || "").replace(/\/$/, "");
const target = base + "/api/alert";
const headers = { "Content-Type": "application/json" };
headers[FORWARD_MARKER] = "1";
const auth = req.headers && (req.headers.authorization || req.headers.Authorization);
if (auth) headers.Authorization = String(auth);
try {
const r = await fetch(target, { method: "POST", headers: headers, body: JSON.stringify(body) });
const text = await r.text();
let data = null;
try { data = JSON.parse(text); } catch (e) { data = null; }
try { res.setHeader("x-sos-relayed", "1"); } catch (e) {}
if (!data || typeof data !== "object" || typeof data.sent !== "boolean") {
return res.status(200).json({ ok: false, sent: false, reason: "relay_unavailable" });
}
return res.status(r.status).json(data);
} catch (e) {
return res.status(200).json({ ok: false, sent: false, reason: "relay_unavailable" });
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

export default async function handler(req, res) {
try {
res.setHeader("Cache-Control", "no-store");
} catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ ok: false, sent: false, reason: "method_not_allowed" });
}

let body = req.body;
if (typeof body === "string") {
try { body = JSON.parse(body); } catch (e) { body = {}; }
}
if (!body || typeof body !== "object") body = {};

if (shouldForward(req)) {
return forwardAlert(req, res, body);
}

const who = await verifyIdentity(req);
if (!who) {
await recordOutcome("no_identity", "identity", "");
return res.status(401).json({ ok: false, sent: false, reason: "no_identity" });
}

if (!kvEnv()) {
await recordOutcome("store_unavailable", "store_env", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "store_unavailable" });
}

const chatId = await kvGet("sos:uid:" + who.uid + ":chat");
if (!chatId) {
await recordOutcome("not_linked", "link_lookup", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "not_linked" });
}

const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (String(process.env.TELEGRAM_DELIVERY || "").toLowerCase() !== "on" || !token) {
await recordOutcome("delivery_off", "switch", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "delivery_off" });
}

// Rate limit per verified identity. This is spam protection, not a safety gate: if the
// store cannot count, the alert still goes out and the degradation is recorded. Losing an
// emergency alert to a cache error is worse than one extra message.
let degraded = "";
const bucket = Math.floor(Date.now() / (RATE_WINDOW_S * 1000));
const rlKey = "sos:rl:" + who.uid + ":" + bucket;
const rlRaw = await kvPost("/incr/" + encodeURIComponent(rlKey));
if (rlRaw === null || rlRaw === undefined || !Number.isFinite(Number(rlRaw))) {
degraded = "rate_limit";
await recordOutcome("store_degraded", "rate_limit", who.uid);
} else {
const hits = Number(rlRaw);
if (hits === 1) await kvPost("/expire/" + encodeURIComponent(rlKey) + "/" + (RATE_WINDOW_S * 2));
if (hits > RATE_LIMIT) {
await recordOutcome("rate_limited", "rate_limit", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "rate_limited" });
}
}

// Dedup: the same alert from the same identity inside a short window goes out once.
const coords = validCoords(body.lat, body.lng);
const dedupKey = "sos:dedup:" + who.uid + ":" + [
String(body.mode || ""),
body.test === true ? "t" : "",
body.safe === true ? "s" : "",
body.cancel === true ? "c" : "",
coords ? coords.lat.toFixed(3) + "," + coords.lng.toFixed(3) : "nofix"
].join("|");
// Dedup is best effort too: "this key already exists" is a real duplicate, but a store
// that cannot answer is not proof of one, and must not silence an alert.
const dedup = await kvSetNXResult(dedupKey, "1", DEDUP_WINDOW_S);
if (dedup === "error") {
degraded = degraded ? degraded + "+dedup" : "dedup";
await recordOutcome("store_degraded", "dedup", who.uid);
}
if (dedup === "exists") {
await recordOutcome("duplicate", "dedup", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "duplicate" });
}

const text = buildText(body, who.username);

try {
const r = await fetch(TELEGRAM_API + "/bot" + token + "/sendMessage", {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify({ chat_id: String(chatId), text: text })
});
let data = null;
try { data = await r.json(); } catch (e) { data = null; }
if (!r.ok || !data || data.ok !== true) {
await recordOutcome("delivery_failed", "telegram", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "delivery_failed" });
}
const messageId = data.result && data.result.message_id ? data.result.message_id : null;
await recordOutcome("sent", degraded ? "telegram_after_" + degraded : "telegram", who.uid);
return res.status(200).json({
ok: true,
sent: true,
message_id: messageId
});
} catch (e) {
await recordOutcome("delivery_failed", "telegram_fetch", who.uid);
return res.status(200).json({ ok: false, sent: false, reason: "delivery_failed" });
}
}
