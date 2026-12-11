// Operator-only health check. Refuses everything unless the operator secret matches.
// It reports shapes, never secrets: no tokens, no chat ids, no usernames.
// Read-only against Telegram (getMe / getWebhookInfo / getChat) unless send=1 is passed.

import crypto from "node:crypto";

const TELEGRAM_API = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";

function kvEnv() {
const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || "";
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || "";
return url && token ? { url: url.replace(/\/$/, ""), token: token } : null;
}

async function kv(path, method) {
const env = kvEnv();
if (!env) return null;
try {
const r = await fetch(env.url + path, { method: method || "GET", headers: { Authorization: "Bearer " + env.token } });
const j = await r.json();
return j ? j.result : null;
} catch (e) {
return null;
}
}

function sameSecret(got, want) {
const a = Buffer.from(String(got || ""), "utf8");
const b = Buffer.from(String(want || ""), "utf8");
if (a.length !== b.length || a.length === 0) return false;
try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

function maskUid(uid) {
const s = String(uid || "");
return s.length <= 4 ? "****" : s.slice(0, 2) + "****" + s.slice(-2);
}

function chatShape(id) {
const s = String(id || "");
return { len: s.length, numeric: /^-?\d+$/.test(s), negative: s.charAt(0) === "-" };
}

async function tg(method, body) {
const token = process.env.TELEGRAM_BOT_TOKEN || "";
if (!token) return { ok: false, error: "no_bot_token" };
try {
const r = await fetch(TELEGRAM_API + "/bot" + token + "/" + method, {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify(body || {})
});
let d = null;
try { d = await r.json(); } catch (e) { d = null; }
if (!d || d.ok !== true) {
return {
ok: false,
status: r.status,
error_code: d && d.error_code ? d.error_code : null,
description: d && d.description ? String(d.description).slice(0, 200) : null
};
}
return { ok: true, result: d.result };
} catch (e) {
return { ok: false, error: "fetch_failed" };
}
}

export default async function handler(req, res) {
try { res.setHeader("Cache-Control", "no-store"); } catch (e) {}

const want = String(process.env.OPERATOR_SECRET || "");
const got = req.headers && (req.headers["x-operator-secret"] || req.headers["X-Operator-Secret"]);
if (!want || !sameSecret(got, want)) {
return res.status(401).json({ ok: false, reason: "bad_operator_secret" });
}

const out = {
ok: true,
build: process.env.VERCEL_GIT_COMMIT_SHA ? String(process.env.VERCEL_GIT_COMMIT_SHA).slice(0, 7) : null,
host: String(req.headers.host || ""),
env: {
store: !!kvEnv(),
bot_token: !!String(process.env.TELEGRAM_BOT_TOKEN || ""),
delivery: String(process.env.TELEGRAM_DELIVERY || "").toLowerCase() === "on" ? "on" : (process.env.TELEGRAM_DELIVERY ? "other" : "missing"),
webhook_secret: !!String(process.env.TELEGRAM_WEBHOOK_SECRET || ""),
webhook_url: String(process.env.TELEGRAM_WEBHOOK_URL || "") || null,
pi_key: !!String(process.env.PI_API_KEY || "")
},
links: [],
last_alert: await kv("/get/sos%3Alast%3Aalert")
};

const me = await tg("getMe", {});
if (me.ok) out.bot = { username: me.result && me.result.username ? String(me.result.username) : null, id: me.result && me.result.id ? String(me.result.id) : null };
else out.bot = { error: me.error || me.description || "failed", code: me.error_code || null };

const wh = await tg("getWebhookInfo", {});
if (wh.ok) {
out.webhook = {
url: wh.result && wh.result.url ? String(wh.result.url) : "",
pending: wh.result && wh.result.pending_update_count ? wh.result.pending_update_count : 0,
last_error: wh.result && wh.result.last_error_message ? String(wh.result.last_error_message).slice(0, 200) : null,
last_error_at: wh.result && wh.result.last_error_date ? wh.result.last_error_date : null
};
} else {
out.webhook = { error: wh.error || wh.description || "failed", code: wh.error_code || null };
}

// Which identities does THIS deployment's store know about, and can the bot reach the chat?
if (kvEnv()) {
const scan = await kv("/scan/0?match=sos%3Auid%3A*%3Achat&count=20", "POST");
let list = [];
if (Array.isArray(scan)) {
const inner = Array.isArray(scan[1]) ? scan[1] : scan;
list = inner.filter((x) => typeof x === "string" && x.indexOf("sos:uid:") === 0);
}
for (const k of list.slice(0, 10)) {
if (typeof k !== "string") continue;
const uid = k.replace(/^sos:uid:/, "").replace(/:chat$/, "");
const chatId = await kv("/get/" + encodeURIComponent(k));
const row = { uid: maskUid(uid), chat: chatShape(chatId) };
if (chatId) {
const chat = await tg("getChat", { chat_id: String(chatId) });
row.chat_ok = chat.ok;
if (chat.ok) row.chat_type = chat.result && chat.result.type ? String(chat.result.type) : null;
else row.chat_error = (chat.description || chat.error || "failed") + (chat.error_code ? " (" + chat.error_code + ")" : "");
if (chat.ok && String(req.query && req.query.send || "") === "1") {
const sent = await tg("sendMessage", { chat_id: String(chatId), text: "🚨 SOS Global\nرسالة تجربة، التطبيق شغال." });
row.sent = sent.ok;
if (sent.ok) row.message_id = sent.result && sent.result.message_id ? sent.result.message_id : null;
else row.send_error = (sent.description || sent.error || "failed") + (sent.error_code ? " (" + sent.error_code + ")" : "");
}
}
out.links.push(row);
}
out.link_count = list.length;
} else {
out.link_count = null;
}

// Live store probe: the exact commands the alert path issues, with the raw answers.
const probe = { host: null, ops: [] };
const envp = kvEnv();
if (envp) {
try { probe.host = new URL(envp.url).host; } catch (e) { probe.host = "unparseable"; }
const nonce = String(Date.now());
const ops = [
{ name: "ping", path: "/ping", method: "GET" },
{ name: "raw_set_nx_first", path: "/", method: "POST", json: ["SET", "sos:probe:" + nonce, "1", "EX", "20", "NX"] },
{ name: "raw_set_nx_second", path: "/", method: "POST", json: ["SET", "sos:probe:" + nonce, "1", "EX", "20", "NX"] },
{ name: "raw_set_nx_pipe_key", path: "/", method: "POST", json: ["SET", "sos:dedup:" + nonce + ":silent|t|||nofix", "1", "EX", "20", "NX"] },
{ name: "q_nx_bare", path: "/set/sos%3Aprobe%3Aq1/1?NX", method: "POST" },
{ name: "q_nx_empty_ex", path: "/set/sos%3Aprobe%3Aq2/1?NX=&EX=20", method: "POST" },
{ name: "q_nx_true_only", path: "/set/sos%3Aprobe%3Aq3/1?NX=true", method: "POST" }
];
for (const o of ops) {
try {
const h = { Authorization: "Bearer " + envp.token };
if (o.json) h["Content-Type"] = "application/json";
const r = await fetch(envp.url + o.path, { method: o.method, headers: h, body: o.json ? JSON.stringify(o.json) : undefined });
const text = await r.text();
probe.ops.push({ op: o.name, status: r.status, body: String(text).slice(0, 300) });
} catch (e) {
probe.ops.push({ op: o.name, status: null, body: "fetch_failed: " + String((e && e.message) || e).slice(0, 160) });
}
}
} else {
probe.host = "no_store_env";
}
out.store_probe = probe;

// Pi API key: a fingerprint, never the value, plus one harmless read-only call.
const piKey = String(process.env.PI_API_KEY || "");
const PI_BASE = String(process.env.PI_API_BASE || "https://api.minepi.com");
out.pi = {
key_present: !!piKey,
key_len: piKey.length,
key_sha12: piKey ? crypto.createHash("sha256").update(piKey).digest("hex").slice(0, 12) : null,
api_base: PI_BASE
};
if (piKey && String((req.query && req.query.pi) || "") === "1") {
const probeId = "sosglobal-probe-" + Date.now();
try {
const r = await fetch(PI_BASE + "/v2/payments/" + encodeURIComponent(probeId), {
headers: { Authorization: "Key " + piKey }
});
let body = null;
try { body = await r.text(); } catch (e) { body = null; }
out.pi.probe = { payment_id: probeId, status: r.status, body: body ? String(body).slice(0, 300) : null };
} catch (e) {
out.pi.probe = { payment_id: probeId, error: String((e && e.message) || e).slice(0, 200) };
}
}

return res.status(200).json(out);
}
