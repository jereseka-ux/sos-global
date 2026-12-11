// Operator-only webhook registration. Requires OPERATOR_SECRET in the environment and a
// matching x-operator-secret header, plus a fixed canonical webhook URL and the webhook
// secret. Nothing here reports or accepts a public caller.

const TELEGRAM_API = process.env.TELEGRAM_API_BASE || "https://api.telegram.org";

import crypto from "node:crypto";

function sameSecret(got, want) {
const a = Buffer.from(String(got || ""), "utf8");
const b = Buffer.from(String(want || ""), "utf8");
if (a.length !== b.length || a.length === 0) return false;
try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

export default async function handler(req, res) {
try { res.setHeader("Cache-Control", "no-store"); } catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ ok: false, reason: "method_not_allowed" });
}

const operator = String(process.env.OPERATOR_SECRET || "");
if (!operator) {
return res.status(403).json({ ok: false, reason: "operator_not_configured" });
}
const got = req.headers && (req.headers["x-operator-secret"] || req.headers["X-Operator-Secret"]);
if (!sameSecret(got, operator)) {
return res.status(401).json({ ok: false, reason: "not_operator" });
}

const token = String(process.env.TELEGRAM_BOT_TOKEN || "");
const webhookSecret = String(process.env.TELEGRAM_WEBHOOK_SECRET || "");
const webhookUrl = String(process.env.TELEGRAM_WEBHOOK_URL || "");

if (!token) return res.status(200).json({ ok: false, reason: "no_token" });
if (!webhookSecret) return res.status(200).json({ ok: false, reason: "no_webhook_secret" });
if (!/^https:\/\/[^\s]+$/.test(webhookUrl)) return res.status(200).json({ ok: false, reason: "no_webhook_url" });

try {
const set = await fetch(TELEGRAM_API + "/bot" + token + "/setWebhook", {
method: "POST",
headers: { "Content-Type": "application/json" },
body: JSON.stringify({
url: webhookUrl,
secret_token: webhookSecret,
allowed_updates: ["message"],
drop_pending_updates: true
})
});
const setData = await set.json().catch(function () { return null; });
if (!set.ok || !setData || setData.ok !== true) {
return res.status(200).json({ ok: false, reason: "set_webhook_failed" });
}

const info = await fetch(TELEGRAM_API + "/bot" + token + "/getWebhookInfo");
const infoData = await info.json().catch(function () { return null; });
const result = infoData && infoData.result ? infoData.result : {};
return res.status(200).json({
ok: true,
webhook: String(result.url || ""),
pending_update_count: Number(result.pending_update_count || 0),
last_error_date: result.last_error_date || null
});
} catch (e) {
return res.status(200).json({ ok: false, reason: "telegram_unreachable" });
}
}
