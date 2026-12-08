// Reads the bot's recent updates and lists the chats it can see, so the group id
// can be copied without any third-party bot and without the token in a browser bar.
// GET only. Nothing is sent and nothing is changed. The token is never returned.

const TELEGRAM_API = "https://api.telegram.org";

const GROUP_TYPES = ["group", "supergroup"];

function collectChats(updates) {
    const byId = new Map();
    for (const update of updates) {
        if (!update || typeof update !== "object") continue;
        const updateId = Number(update.update_id) || 0;
        for (const key of Object.keys(update)) {
            const value = update[key];
            if (!value || typeof value !== "object") continue;
            const chat = value.chat;
            if (!chat || chat.id === undefined || chat.id === null) continue;
            const id = String(chat.id);
            const prev = byId.get(id);
            if (prev && prev.seen_update >= updateId) continue;
            byId.set(id, {
                chat_id: id,
                type: chat.type || "unknown",
                title: chat.title || chat.username || [chat.first_name, chat.last_name].filter(Boolean).join(" ") || "",
                seen_update: updateId
            });
        }
    }
    const list = Array.from(byId.values());
    const rank = c => (GROUP_TYPES.indexOf(c.type) !== -1 ? 0 : c.type === "channel" ? 1 : 2);
    list.sort((a, b) => (rank(a) - rank(b)) || (b.seen_update - a.seen_update));
    return list.map(c => ({ chat_id: c.chat_id, type: c.type, title: c.title }));
}

export default async function handler(req, res) {
    try { res.setHeader("Cache-Control", "no-store"); } catch (e) {}

    if (req.method !== "GET" && req.method !== "HEAD") {
        return res.status(405).json({ ok: false, reason: "method_not_allowed" });
    }

    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) {
        return res.status(200).json({
            ok: false,
            reason: "not_configured",
            message: "المتغير TELEGRAM_BOT_TOKEN مش موجود في Vercel. ضيفه في Settings ثم Environment Variables وبعدها اعمل Redeploy."
        });
    }

    try {
        const r = await fetch(TELEGRAM_API + "/bot" + token + "/getUpdates");
        let data = null;
        try { data = await r.json(); } catch (e) { data = null; }

        if (!data || data.ok !== true) {
            const desc = data && typeof data.description === "string" ? data.description.slice(0, 200) : "";
            const webhook = /webhook/i.test(desc);
            return res.status(200).json({
                ok: false,
                reason: "telegram_error",
                description: desc,
                message: webhook
                    ? "البوت مربوط بـ webhook، فلازم يتشال الأول قبل ما نقرأ التحديثات."
                    : "تيليجرام رفض الطلب. راجع إن التوكن مظبوط في Vercel، وبعدها اعمل Redeploy."
            });
        }

        const updates = Array.isArray(data.result) ? data.result : [];
        const chats = collectChats(updates);

        if (!chats.length) {
            return res.status(200).json({
                ok: true,
                pick: null,
                message: "مفيش أي محادثة ظاهرة للبوت لحد دلوقتي.",
                hint: "افتح جروب SOS Global واكتب أي رسالة فيها منشن للبوت (اكتب @ واختار اسم البوت من اللي هيظهر)، وبعدها اعمل تحديث للصفحة دي. تيليجرام بيحفظ الحدث ده 24 ساعة بس.",
                chats: [],
                updates_seen: updates.length
            });
        }

        const best = chats[0];
        const kind = best.type === "supergroup" || best.type === "group" ? "جروب" : best.type === "channel" ? "قناة" : "محادثة خاصة";
        return res.status(200).json({
            ok: true,
            pick: best.chat_id,
            message: "الرقم اللي تحطه في TELEGRAM_CHAT_ID هو " + best.chat_id + " (" + kind + (best.title ? " " + best.title : "") + ").",
            most_likely: best,
            chats: chats,
            updates_seen: updates.length,
            note: "أي حد عنده الرابط ده يقدر يشوف الأرقام دي. بعد ما تاخد الرقم، امسح الملف api/idcheck.js من الريبو لو مش عايزه يفضل شغال."
        });
    } catch (e) {
        return res.status(200).json({
            ok: false,
            reason: "request_failed",
            message: "مش قادر أوصل لتيليجرام من السيرفر. جرب تحديث الصفحة تاني."
        });
    }
}
