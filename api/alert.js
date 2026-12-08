// SOS Global alert relay.
// Reads TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID from the Vercel project environment.
// The token is never returned in a response, a log or an error message.

const TELEGRAM_API = "https://api.telegram.org";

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

function buildText(body) {
    const loud = String(body.mode) === "loud";
    const lines = [];
    lines.push("🚨 SOS Global");
    lines.push(loud ? "إنذار بصوت عال" : "استغاثة صامتة");
    lines.push("الطريقة: " + viaLabel(body.via));
    const rawUser = typeof body.username === "string" ? body.username.trim().replace(/^@+/, "") : "";
    lines.push("المستخدم: " + (rawUser ? "@" + rawUser : "مش مسجّل دخول بـ Pi"));

    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const hasFix =
        body.lat !== null && body.lat !== undefined && body.lat !== "" &&
        body.lng !== null && body.lng !== undefined && body.lng !== "" &&
        Number.isFinite(lat) && Number.isFinite(lng);

    if (hasFix) {
        lines.push("الإحداثيات: " + lat.toFixed(6) + ", " + lng.toFixed(6));
        const acc = Number(body.accuracy);
        if (Number.isFinite(acc) && acc > 0) lines.push("الدقة: " + Math.round(acc) + " متر");
        const link = typeof body.mapsUrl === "string" && /^https:\/\//i.test(body.mapsUrl)
            ? body.mapsUrl
            : "https://maps.google.com/?q=" + lat.toFixed(6) + "," + lng.toFixed(6);
        lines.push("الخريطة: " + link);
    } else {
        lines.push("الإحداثيات: لسه مش متحددة");
    }

    lines.push("الوقت: " + fmtTime(body.ts));
    return lines.join("\n");
}

export default async function handler(req, res) {
    try {
        res.setHeader("Cache-Control", "no-store");
    } catch (e) {}

    if (req.method !== "POST") {
        return res.status(405).json({ ok: false, reason: "method_not_allowed" });
    }

    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;
    if (!token || !chatId) {
        return res.status(200).json({ ok: false, reason: "not_configured" });
    }

    try {
        let body = req.body;
        if (typeof body === "string") {
            try { body = JSON.parse(body); } catch (e) { body = {}; }
        }
        if (!body || typeof body !== "object") body = {};

        const text = buildText(body);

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
