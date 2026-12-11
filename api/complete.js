// Completes a Pi payment. Same lock as approve: a proven Pi identity, and the payment must
// belong to that identity, before anything is forwarded to the Pi payment API.

const PI_API = process.env.PI_API_BASE || "https://api.minepi.com";

function bearer(req) {
const h = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || "");
const m = h.match(/^Bearer\s+([A-Za-z0-9._\-]{10,4096})$/);
return m ? m[1] : "";
}

async function whoIs(req) {
const tok = bearer(req);
if (!tok) return "";
try {
const r = await fetch(PI_API + "/v2/me", { headers: { Authorization: "Bearer " + tok } });
if (!r.ok) return "";
const me = await r.json();
if (!me || typeof me !== "object") return "";
return typeof me.uid === "string" ? me.uid : (me.user && typeof me.user.uid === "string" ? me.user.uid : "");
} catch (e) {
return "";
}
}

export default async function handler(req, res) {
try { res.setHeader("Cache-Control", "no-store"); } catch (e) {}

if (req.method !== "POST") {
return res.status(405).json({ error: "Method not allowed" });
}

const uid = await whoIs(req);
if (!uid) {
return res.status(401).json({ error: "unauthorized" });
}

const paymentId = req.body && req.body.paymentId;
const txid = req.body && req.body.txid;
if (!paymentId) {
return res.status(400).json({ error: "Missing paymentId" });
}
if (!txid) {
return res.status(400).json({ error: "Missing txid" });
}

const serverKey = process.env.PI_API_KEY;
if (!serverKey) {
return res.status(500).json({ error: "Server Pi API Key not configured" });
}

try {
const look = await fetch(PI_API + "/v2/payments/" + encodeURIComponent(paymentId), {
headers: { Authorization: "Key " + serverKey }
});
if (!look.ok) {
return res.status(502).json({ error: "payment_lookup_failed" });
}
const p = await look.json();
if (!p || String(p.user_uid || "") !== uid) {
return res.status(403).json({ error: "not_your_payment" });
}
} catch (e) {
return res.status(502).json({ error: "payment_lookup_failed" });
}

try {
const response = await fetch(PI_API + "/v2/payments/" + encodeURIComponent(paymentId) + "/complete", {
method: "POST",
headers: { "Authorization": "Key " + serverKey, "Content-Type": "application/json" },
body: JSON.stringify({ txid: txid })
});
if (!response.ok) {
let errorData = null;
try { errorData = await response.json(); } catch (e) { errorData = null; }
return res.status(response.status).json({ error: errorData || "complete_failed" });
}
const payment = await response.json();
return res.status(200).json(payment);
} catch (error) {
return res.status(500).json({ error: "complete_failed" });
}
}
