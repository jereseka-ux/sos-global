// SOS Global alert relay.
// Reads TELEGRAM_BOT_TOKEN from the Vercel project environment and sends the alert
// to the chat that belongs to this user, falling back to TELEGRAM_CHAT_ID.
// The token is never returned in a response, a log or an error message.
// The area name comes from a free OpenStreetMap lookup. That lookup is a read only:
// nothing is stored, here or at the service, and it never blocks or fails the alert.

const TELEGRAM_API = "https://api.telegram.org";
const NOMINATIM = "https://nominatim.openstreetmap.org/reverse";
const GEO_USER_AGENT = "SOSGlobal/1.0 (https://sos-global-main.vercel.app)";
const GEO_TIMEOUT_MS = 1200;

// Area names, kept in this warm instance only. Nothing is written to any store.
const geoCache = new Map();
let lastGeoCall = 0;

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

function cleanBidi(str) {
return String(str).replace(/[\u200e\u200f\u061c]/g, "").trim();
}

function fmtTime(ts) {
const d = new Date(Number.isFinite(Number(ts)) ? Number(ts) : Date.now());
try {
const date = new Intl.DateTimeFormat("ar-EG", {
timeZone: "Africa/Cairo", day: "numeric", month: "long", year: "numeric"
}).format(d);
const time = new Intl.DateTimeFormat("ar-EG", {
timeZone: "Africa/Cairo", hour: "numeric", minute: "2-digit"
}).format(d);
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

// Age of the position we are about to print, in whole minutes. The app sends
// fixTs (when the device got that fix); an older app build sends only ts.
function fixAgeMinutes(body) {
const fixTs = Number(body.fixTs);
if (Number.isFinite(fixTs) && fixTs > 0) return Math.max(0, Math.round((Date.now() - fixTs) / 60000));
const sentTs = Number(body.ts);
if (Number.isFinite(sentTs) && sentTs > 0) return Math.max(0, Math.round((Date.now() - sentTs) / 60000));
return null;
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

function areaFromAddress(a) {
if (!a || typeof a !== "object") return "";
function pick(keys) {
for (let i = 0; i < keys.length; i++) {
const v = a[keys[i]];
if (typeof v === "string" && v.trim()) return v.trim();
}
return "";
}
const near = pick(["neighbourhood", "suburb", "quarter", "city_district", "village", "town", "hamlet", "residential"]);
const city = pick(["city", "town", "municipality", "county", "state_district", "state", "governorate"]);
const parts = [];
if (near) parts.push(near);
if (city && city !== near) parts.push(city);
return parts.join("، ");
}

// One lookup, short timeout, one call per second at most. Any problem returns ""
// and the alert goes out with the coordinates exactly as before.
async function geocodeArea(lat, lng) {
const key = lat.toFixed(3) + "," + lng.toFixed(3);
if (geoCache.has(key)) return geoCache.get(key);
const now = Date.now();
if (now - lastGeoCall < 1000) return "";
lastGeoCall = now;
const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
const timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, GEO_TIMEOUT_MS);
try {
const url = NOMINATIM +
"?format=jsonv2&lat=" + encodeURIComponent(lat.toFixed(5)) +
"&lon=" + encodeURIComponent(lng.toFixed(5)) +
"&zoom=14&addressdetails=1&accept-language=ar";
const r = await fetch(url, {
headers: { "User-Agent": GEO_USER_AGENT, "Accept-Language": "ar" },
signal: ctrl ? ctrl.signal : undefined
});
if (!r.ok) return "";
const j = await r.json();
const area = areaFromAddress(j && j.address);
if (area) {
if (geoCache.size > 200) geoCache.clear();
geoCache.set(key, area);
}
return area;
} catch (e) {
return "";
} finally {
clearTimeout(timer);
}
}

async function buildText(body) {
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
const rawUser = typeof body.username === "string" ? body.username.trim().replace(/^@+/, "") : "";
lines.push("المستخدم: " + (rawUser ? "@" + rawUser : "مش مسجّل دخول بـ Pi"));

if (!isCancel) {
const lat = Number(body.lat);
const lng = Number(body.lng);
const hasFix =
body.lat !== null && body.lat !== undefined && body.lat !== "" &&
body.lng !== null && body.lng !== undefined && body.lng !== "" &&
Number.isFinite(lat) && Number.isFinite(lng);

if (hasFix) {
const ageMin = fixAgeMinutes(body);
// A fix older than two minutes is the last known place, not the current one.
const asLastKnown = isSafe || (ageMin !== null && ageMin >= 2);
const place = await geocodeArea(lat, lng);
const coords = lat.toFixed(6) + ", " + lng.toFixed(6);
if (place) {
lines.push(asLastKnown
? "آخر مكان معروف: " + place + (ageMin !== null ? "، " + ageLabel(ageMin) : "")
: "المكان: " + place);
} else {
lines.push(asLastKnown
? "آخر مكان معروف: " + coords + (ageMin !== null ? "، " + ageLabel(ageMin) : "")
: "الإحداثيات: " + coords);
}
const acc = Number(body.accuracy);
if (Number.isFinite(acc) && acc > 0) lines.push("الدقة: " + Math.round(acc) + " متر");
const link = typeof body.mapsUrl === "string" && /^https:\/\//i.test(body.mapsUrl)
? body.mapsUrl
: "https://maps.google.com/?q=" + lat.toFixed(6) + "," + lng.toFixed(6);
lines.push("الخريطة: " + link);
} else {
lines.push("الإحداثيات: لسه مش متحددة");
}
}

lines.push("الوقت: " + fmtTime(body.ts));
return lines.join("\n");
}

// The chat that belongs to this device. Once a user is linked their alert goes
// to their own chat and nowhere else; the shared group is only the fallback.
async function chatFor(body) {
const code = typeof body.link === "string" ? body.link.trim().toUpperCase() : "";
if (code && /^[A-Z0-9]{4,32}$/.test(code)) {
const chatId = await kvGet("sos:link:" + code);
if (chatId) return String(chatId);
}
return String(process.env.TELEGRAM_CHAT_ID || "");
}

export default async function handler(req, res) {
try {
res.setHeader("Cache-Control", "no-store");
} catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ ok: false, reason: "method_not_allowed" });
}

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
return res.status(200).json({ ok: false, reason: "not_configured" });
}

try {
let body = req.body;
if (typeof body === "string") {
try { body = JSON.parse(body); } catch (e) { body = {}; }
}
if (!body || typeof body !== "object") body = {};

const chatId = await chatFor(body);
if (!chatId) {
return res.status(200).json({ ok: false, reason: "not_configured" });
}

const text = await buildText(body);

const r = await fetch(TELEGRAM_API + "/bot" + token + "/sendMessage", {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify({ chat_id: chatId, text: text })
});

let data = null;
try { data = await r.json(); } catch (e) { data = null; }

if (!r.ok || !data || data.ok !== true) {
const desc = data && typeof data.description === "string" ? data.description.slice(0, 200) : "";
return res.status(200).json({ ok: false, reason: "telegram_error", status: r.status, description: desc });
}

return res.status(200).json({
ok: true,
message_id: data.result && data.result.message_id ? data.result.message_id : null
});
} catch (e) {
return res.status(200).json({ ok: false, reason: "request_failed" });
}
}
