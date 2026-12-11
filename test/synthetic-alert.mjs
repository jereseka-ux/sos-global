// Synthetic tests for the fail-closed alert build.
//
// Nothing leaves the machine: every outbound request is intercepted and recorded, and the
// test fails if any request goes to a host other than the Pi API, the store or Telegram.
// Run: node test/synthetic-alert.mjs
//
// Synthetic tests for the fail-closed build. No real Telegram, no real Pi, no real store,
// no real network: every outbound request is intercepted and recorded.
import fs from "node:fs";
import path from "node:path";

const SRC = new URL("../api", import.meta.url).pathname;
const OUT = "/tmp/sos-api-test";
fs.mkdirSync(OUT, { recursive: true });
for (const f of ["alert.js", "link-start.js", "link-status.js", "telegram-webhook.js", "telegram-setup.js"]) {
  fs.copyFileSync(path.join(SRC, f), path.join(OUT, f.replace(/\.js$/, ".mjs")));
}

// ---------- mocks ----------
const kv = new Map(); // key -> {v, exp}
const sends = [];
const requests = [];
const relayHits = [];
let relayMode = "ok";
let storeFailOp = "";
let storeFailRawSet = false;
let msgId = 100;

function kvGetRaw(k) {
  const e = kv.get(k);
  if (!e) return null;
  if (e.exp && e.exp < Date.now()) { kv.delete(k); return null; }
  return e.v;
}

function mockFetch(url, opts = {}) {
  const u = String(url);
  const method = (opts.method || "GET").toUpperCase();
  requests.push(method + " " + u);
  const reply = (status, obj) => Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(obj),
    text: () => Promise.resolve(JSON.stringify(obj))
  });

  // Pi identity
  if (u === "https://api.minepi.com/v2/me") {
    const h = (opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || "";
    const tok = String(h).replace(/^Bearer\s+/, "");
    const users = {
      "tok-alice-aaaaaaaaaaaa": { uid: "uid-alice", username: "alice_pi" },
      "tok-bob-bbbbbbbbbbbbbb": { uid: "uid-bob", username: "bob_pi" }
    };
    if (users[tok]) return reply(200, users[tok]);
    return reply(401, { error: "invalid_token" });
  }

  // Upstash-style store
  if (u.startsWith("http://store.test")) {
    const p = new URL(u).pathname;
    if (p === "/" && opts.body) {
      let cmd = null;
      try { cmd = JSON.parse(opts.body); } catch (e) { cmd = null; }
      if (!Array.isArray(cmd)) return reply(400, { error: "ERR bad request" });
      const opc = String(cmd[0] || "").toUpperCase();
      if (opc !== "SET") return reply(404, { error: "unknown_command" });
      if (storeFailRawSet) return reply(400, { error: "ERR syntax error" });
      const rkey = String(cmd[1]);
      const rval = String(cmd[2]);
      const rest = cmd.slice(3).map((x) => String(x).toUpperCase());
      const rnx = rest.indexOf("NX") !== -1;
      const exIdx = rest.indexOf("EX");
      const rex = exIdx === -1 ? 0 : Number(cmd[3 + exIdx + 1]);
      if (rnx && kvGetRaw(rkey) !== null) return reply(200, { result: null });
      kv.set(rkey, { v: rval, exp: rex ? Date.now() + rex * 1000 : 0 });
      return reply(200, { result: "OK" });
    }
    const parts = p.split("/").filter(Boolean);
    const op = parts[0];
    const key = decodeURIComponent(parts[1] || "");
    if (storeFailOp && op === storeFailOp) return reply(500, { error: "store_down" });
    if (op === "get") return reply(200, { result: kvGetRaw(key) });
    if (op === "set") {
      const val = decodeURIComponent(parts[2] || "");
      const q = new URL(u).searchParams;
      // the real store rejects NX written as a value, and the mock must too
      if (q.get("NX") === "true" || q.get("NX") === "false") return reply(400, { error: "ERR syntax error" });
      const nx = q.get("NX") === "true";
      const ex = Number(q.get("EX") || 0);
      if (nx && kvGetRaw(key) !== null) return reply(200, { result: null });
      kv.set(key, { v: val, exp: ex ? Date.now() + ex * 1000 : 0 });
      return reply(200, { result: "OK" });
    }
    if (op === "incr") {
      const cur = Number(kvGetRaw(key) || 0) + 1;
      const prev = kv.get(key);
      kv.set(key, { v: String(cur), exp: prev ? prev.exp : 0 });
      return reply(200, { result: cur });
    }
    if (op === "expire") {
      const secs = Number(parts[2] || 0);
      const prev = kv.get(key);
      if (prev) kv.set(key, { v: prev.v, exp: Date.now() + secs * 1000 });
      return reply(200, { result: prev ? 1 : 0 });
    }
    if (op === "del") {
      const had = kv.delete(key);
      return reply(200, { result: had ? 1 : 0 });
    }
    return reply(404, { error: "unknown_op" });
  }

  // Telegram
  if (u.startsWith("https://api.telegram.org/")) {
    const m = u.match(/^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)/);
    if (!m) return reply(404, { ok: false });
    const [, token, call] = m;
    if (call === "sendMessage") {
      const body = JSON.parse(opts.body || "{}");
      sends.push({ token, chat_id: String(body.chat_id), text: String(body.text || "") });
      return reply(200, { ok: true, result: { message_id: ++msgId } });
    }
    if (call === "setWebhook") {
      const body = JSON.parse(opts.body || "{}");
      return reply(200, { ok: true, result: true, _body: body });
    }
    if (call === "getWebhookInfo") {
      return reply(200, { ok: true, result: { url: "https://example.test/api/telegram-webhook", pending_update_count: 0 } });
    }
    return reply(404, { ok: false });
  }

  // The canonical deployment, reached by the relay on the domain that has no bot token.
  if (u === "https://sos-global.vercel.app/api/alert") {
    relayHits.push({
      auth: (opts.headers && (opts.headers.Authorization || opts.headers.authorization)) || "",
      marked: (opts.headers && (opts.headers["x-sos-relayed"] || opts.headers["X-Sos-Relayed"])) || ""
    });
    if (relayMode === "broken") {
      return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(null), text: () => Promise.resolve("not json") });
    }
    return (async () => {
      const saved = process.env.TELEGRAM_BOT_TOKEN;
      process.env.TELEGRAM_BOT_TOKEN = "TESTBOT:token";
      const out = await call(senderHandler, { method: "POST", headers: opts.headers || {}, body: JSON.parse(opts.body || "{}") });
      if (saved === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = saved;
      return { ok: out.status >= 200 && out.status < 300, status: out.status, json: () => Promise.resolve(out.body), text: () => Promise.resolve(JSON.stringify(out.body)) };
    })();
  }

  return reply(500, { error: "unexpected_host " + u });
}

globalThis.fetch = mockFetch;

// ---------- env ----------
process.env.PI_API_BASE = "https://api.minepi.com";
process.env.TELEGRAM_API_BASE = "https://api.telegram.org";
process.env.KV_REST_API_URL = "http://store.test";
process.env.KV_REST_API_TOKEN = "test-store-token";
process.env.TELEGRAM_BOT_TOKEN = "TESTBOT:token";
process.env.TELEGRAM_BOT_USERNAME = "sos_test_bot";
process.env.TELEGRAM_WEBHOOK_SECRET = "hook-secret-123";
process.env.TELEGRAM_WEBHOOK_URL = "https://example.test/api/telegram-webhook";
process.env.OPERATOR_SECRET = "operator-secret-456";
delete process.env.TELEGRAM_DELIVERY;

const senderHandler = (await import("file://" + OUT + "/alert.mjs")).default;
const alert = senderHandler;
const linkStart = (await import("file://" + OUT + "/link-start.mjs")).default;
const linkStatus = (await import("file://" + OUT + "/link-status.mjs")).default;
const webhook = (await import("file://" + OUT + "/telegram-webhook.mjs")).default;
const setup = (await import("file://" + OUT + "/telegram-setup.mjs")).default;

function call(handler, { method = "POST", headers = {}, body = {} } = {}) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(obj) { resolve({ status: this.statusCode, body: obj }); return this; }
    };
    Promise.resolve(handler({ method, headers, body }, res)).catch((e) => {
      resolve({ status: -1, body: { thrown: String(e && e.message) } });
    });
  });
}

const ALICE = { Authorization: "Bearer tok-alice-aaaaaaaaaaaa" };
const BOB = { Authorization: "Bearer tok-bob-bbbbbbbbbbbbbb" };

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name + (extra ? "  -> " + JSON.stringify(extra) : "")); }
}

const coords = { lat: 30.012345, lng: 31.204567, accuracy: 14, fixTs: Date.now() - 120000 };

// 1. no identity
let r = await call(alert, { body: { mode: "silent", via: "tap", ...coords } });
check("alert with no identity is refused", r.status === 401 && r.body.reason === "no_identity", r);
check("alert with no identity sends nothing", sends.length === 0);

// 2. bad token
r = await call(alert, { headers: { Authorization: "Bearer tok-wrong-000000000000" }, body: { mode: "silent", ...coords } });
check("alert with a bad token is refused", r.status === 401 && r.body.reason === "no_identity", r);
check("alert with a bad token sends nothing", sends.length === 0);

// 3. valid identity, no linked chat
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", ...coords } });
check("unlinked identity gets not_linked", r.status === 200 && r.body.sent === false && r.body.reason === "not_linked", r);
check("unlinked identity sends nothing", sends.length === 0);

// 4. linked but delivery switch off
kv.set("sos:uid:uid-alice:chat", { v: "1001", exp: 0 });
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", ...coords } });
check("delivery off is reported", r.body.sent === false && r.body.reason === "delivery_off", r);
check("delivery off sends nothing", sends.length === 0);

// 5. two linked users, delivery on
process.env.TELEGRAM_DELIVERY = "on";
kv.set("sos:uid:uid-bob:chat", { v: "2002", exp: 0 });
r = await call(alert, { headers: ALICE, body: { mode: "loud", via: "button", ...coords, username: "spoofed_name", link: "EVILCODE" } });
check("linked identity sends", r.status === 200 && r.body.sent === true, r);
check("alice alert reaches only alice chat", sends.length === 1 && sends[0].chat_id === "1001", sends);
const aliceText = sends[0] ? sends[0].text : "";
check("alert text carries coordinates", aliceText.indexOf("30.012345, 31.204567") !== -1, aliceText);
check("alert text carries a map link built from those numbers",
  aliceText.indexOf("https://www.google.com/maps/search/?api=1&query=30.012345,31.204567") !== -1, aliceText);
check("alert text has no place name and no client code",
  aliceText.indexOf("ساقية") === -1 && aliceText.indexOf("EVILCODE") === -1, aliceText);
check("alert text uses the verified username, not the body one",
  aliceText.indexOf("@alice_pi") !== -1 && aliceText.indexOf("spoofed_name") === -1, aliceText);
check("alert text states the age of the fix", /من\s*2\s*دقايق/.test(aliceText), aliceText);

r = await call(alert, { headers: BOB, body: { mode: "silent", via: "tap", lat: 24.713600, lng: 46.675300, accuracy: 8, fixTs: Date.now() } });
check("bob alert reaches only bob chat", sends.length === 2 && sends[1].chat_id === "2002", sends);

// 6. dedup
r = await call(alert, { headers: BOB, body: { mode: "silent", via: "tap", lat: 24.713600, lng: 46.675300, accuracy: 8, fixTs: Date.now() } });
check("identical alert inside the window is a duplicate", r.body.sent === false && r.body.reason === "duplicate", r);
check("duplicate sends nothing new", sends.length === 2, sends.length);

// 7. rate limit
let limited = 0, sentCount = 0;
for (let i = 0; i < 8; i++) {
  const rr = await call(alert, { headers: BOB, body: { mode: "silent", via: "tap", lat: 24.7136 + i * 0.01, lng: 46.6753, accuracy: 8, fixTs: Date.now() } });
  if (rr.body.reason === "rate_limited") limited++;
  if (rr.body.sent === true) sentCount++;
}
check("rate limit stops the flood", limited >= 1 && sentCount <= 6, { limited, sentCount });

// 8. invalid coordinates are not turned into a link
const before = sends.length;
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", lat: 999, lng: "31.2", accuracy: 10, fixTs: Date.now() } });
check("bad coordinates still report no fix", r.body.sent === true && sends.length === before + 1, r);
check("bad coordinates produce no map link", sends[sends.length - 1].text.indexOf("maps/search") === -1, sends[sends.length - 1].text);
check("bad coordinates say the fix is not ready", sends[sends.length - 1].text.indexOf("لسه مش متحددة") !== -1, sends[sends.length - 1].text);

// 9. pairing: no identity
r = await call(linkStart, {});
check("link-start refuses an anonymous caller", r.status === 401 && r.body.reason === "no_identity", r);

// 10. pairing: code issued, webhook requires the secret
r = await call(linkStart, { headers: ALICE });
check("link-start issues a code for a verified identity", r.body.ok === true && typeof r.body.code === "string" && r.body.code.length === 8, r);
const code = r.body.code;
const deepLinkOk = String(r.body.deep_link || "").indexOf("https://t.me/sos_test_bot?start=" + code) === 0;
check("link-start returns a deep link with the code", deepLinkOk, r.body.deep_link);

let w = await call(webhook, { headers: {}, body: { message: { chat: { id: 3003 }, text: "/start " + code } } });
check("webhook refuses a request with no secret header", w.status === 401 && w.body.reason === "bad_secret", w);
w = await call(webhook, { headers: { "x-telegram-bot-api-secret-token": "wrong" }, body: { message: { chat: { id: 3003 }, text: "/start " + code } } });
check("webhook refuses a wrong secret", w.status === 401, w);
const oldSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
delete process.env.TELEGRAM_WEBHOOK_SECRET;
const webhook2 = (await import("file://" + OUT + "/telegram-webhook.mjs?nosecret=1")).default;
w = await call(webhook2, { headers: { "x-telegram-bot-api-secret-token": "hook-secret-123" }, body: { message: { chat: { id: 3003 }, text: "/start " + code } } });
check("webhook refuses everything when no secret is configured", w.status === 403 && w.body.reason === "no_secret_configured", w);
process.env.TELEGRAM_WEBHOOK_SECRET = oldSecret;

// 11. pairing: one use only
w = await call(webhook, { headers: { "x-telegram-bot-api-secret-token": "hook-secret-123" }, body: { message: { chat: { id: 3003 }, text: "/start " + code } } });
check("webhook binds the chat with a valid code", w.body.bound === true, w);
check("binding is stored for the identity the code was issued for", kvGetRaw("sos:uid:uid-alice:chat") === "3003", kvGetRaw("sos:uid:uid-alice:chat"));
w = await call(webhook, { headers: { "x-telegram-bot-api-secret-token": "hook-secret-123" }, body: { message: { chat: { id: 4004 }, text: "/start " + code } } });
check("the same code cannot be used twice", w.body.bound === false && w.body.reason === "bad_code", w);

// 12. pairing: a newer code cancels the older one
r = await call(linkStart, { headers: ALICE });
const code2 = r.body.code;
r = await call(linkStart, { headers: ALICE });
const code3 = r.body.code;
w = await call(webhook, { headers: { "x-telegram-bot-api-secret-token": "hook-secret-123" }, body: { message: { chat: { id: 5005 }, text: "/start " + code2 } } });
check("an older code is refused once a newer one exists", w.body.bound === false && w.body.reason === "stale_code", w);

// 13. /stop unbinds
w = await call(webhook, { headers: { "x-telegram-bot-api-secret-token": "hook-secret-123" }, body: { message: { chat: { id: 3003 }, text: "/stop" } } });
check("/stop removes the binding", w.body.unbound === true && kvGetRaw("sos:uid:uid-alice:chat") === null, w);
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", ...coords } });
check("after /stop the identity is unlinked again", r.body.reason === "not_linked", r);

// 14. link-status
kv.set("sos:uid:uid-bob:chat", { v: "2002", exp: 0 });
r = await call(linkStatus, { headers: BOB });
check("link-status reports a linked identity", r.body.ok === true && r.body.linked === true, r);
r = await call(linkStatus, { headers: ALICE });
check("link-status reports an unlinked identity", r.body.linked === false, r);
r = await call(linkStatus, {});
check("link-status refuses an anonymous caller", r.status === 401, r);

// 15. operator-only webhook registration
r = await call(setup, {});
check("telegram-setup refuses a caller with no operator header", r.status === 401 || r.body.reason === "not_operator", r);
r = await call(setup, { headers: { "x-operator-secret": "nope" } });
check("telegram-setup refuses a wrong operator secret", r.status === 401, r);
const oldHook = process.env.TELEGRAM_WEBHOOK_SECRET;
delete process.env.TELEGRAM_WEBHOOK_SECRET;
const setup2 = (await import("file://" + OUT + "/telegram-setup.mjs?nohook=1")).default;
r = await call(setup2, { headers: { "x-operator-secret": "operator-secret-456" } });
check("telegram-setup refuses to register without a webhook secret", r.body.ok === false && r.body.reason === "no_webhook_secret", r);
process.env.TELEGRAM_WEBHOOK_SECRET = oldHook;
r = await call(setup, { headers: { "x-operator-secret": "operator-secret-456" } });
check("telegram-setup registers with the operator secret", r.body.ok === true, r);
check("telegram-setup never returns the bot token", JSON.stringify(r.body).indexOf("TESTBOT") === -1, r.body);

// 16. no geocoding, no third-party host at all
const hosts = new Set(requests.map((x) => x.split(" ")[1].replace(/^https?:\/\//, "").split("/")[0]));
const allowed = new Set(["api.minepi.com", "store.test", "api.telegram.org"]);
const stray = [...hosts].filter((h) => !allowed.has(h));
check("no request leaves for any other host (no geocoding)", stray.length === 0, stray);
check("nominatim is never called", requests.filter((x) => x.indexOf("nominatim") !== -1 || x.indexOf("openstreetmap") !== -1).length === 0);

// 17. no fix timestamp means the age is stated as unknown, not invented
for (const k of [...kv.keys()]) if (k.startsWith("sos:rl:") || k.startsWith("sos:dedup:")) kv.delete(k);
kv.set("sos:uid:uid-alice:chat", { v: "1001", exp: 0 });
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", lat: 24.9, lng: 46.9, accuracy: 30 } });
check("a fix with no timestamp still sends", r.body.sent === true, r);
const unkText = sends[sends.length - 1].text;
check("a fix with no timestamp says the age is unknown", unkText.indexOf("عمر القراءة مش معروف") !== -1, unkText);

// 18. a future timestamp is not believed
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", lat: 24.95, lng: 46.95, accuracy: 30, fixTs: Date.now() + 3600000 } });
check("a future fix timestamp still sends", r.body.sent === true, r);
check("a future fix timestamp is treated as unknown", sends[sends.length - 1].text.indexOf("عمر القراءة مش معروف") !== -1, sends[sends.length - 1].text);

// 19. webhook ignores anything that is not a command
const beforeB = kvGetRaw("sos:uid:uid-bob:chat");
w = await call(webhook, { headers: { "x-telegram-bot-api-secret-token": "hook-secret-123" }, body: { message: { chat: { id: 2002 }, text: "hello" } } });
check("a plain message changes no binding", kvGetRaw("sos:uid:uid-bob:chat") === beforeB, w);

// 20. no store configured means nothing is sent
const savedUrl = process.env.KV_REST_API_URL;
delete process.env.KV_REST_API_URL;
const alertNoStore = (await import("file://" + OUT + "/alert.mjs?nostore=1")).default;
const beforeS = sends.length;
r = await call(alertNoStore, { headers: ALICE, body: { mode: "silent", via: "tap", ...coords } });
check("a missing store is reported, not guessed", r.body.sent === false && r.body.reason === "store_unavailable", r);
check("a missing store sends nothing", sends.length === beforeS, sends.length);
process.env.KV_REST_API_URL = savedUrl;

// ---------- relay: the domain without a bot token forwards to the one that sends ----------
delete process.env.TELEGRAM_BOT_TOKEN;
kv.set("sos:uid:uid-alice:chat", { v: "1001", exp: 0 });
for (const k of [...kv.keys()]) if (k.startsWith("sos:rl:") || k.startsWith("sos:dedup:")) kv.delete(k);

const beforeRelay = sends.length;
const relayHitsBefore = relayHits.length;
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", lat: 30.5, lng: 31.5, accuracy: 12, fixTs: Date.now() } });
check("a domain with no bot token relays the call", relayHits.length === relayHitsBefore + 1, relayHits);
check("the relay carries the caller's Authorization header unchanged", relayHits[relayHits.length - 1].auth === ALICE.Authorization, relayHits[relayHits.length - 1]);
check("the relay marks the request so it cannot bounce", relayHits[relayHits.length - 1].marked === "1", relayHits[relayHits.length - 1]);
check("the relayed alert arrives exactly once", sends.length === beforeRelay + 1 && sends[sends.length - 1].chat_id === "1001", sends.slice(-2));
check("the relayed answer says sent", r.status === 200 && r.body.sent === true, r);

// a relayed request that comes back must not forward again
const hitsNow = relayHits.length;
const sendsNow = sends.length;
r = await call(alert, { headers: { ...ALICE, "x-sos-relayed": "1" }, body: { mode: "silent", via: "tap", lat: 30.5, lng: 31.5, accuracy: 12, fixTs: Date.now() } });
check("a marked request never forwards again", relayHits.length === hitsNow, relayHits.length);
check("a marked request on a tokenless domain sends nothing", sends.length === sendsNow && r.body.sent === false && r.body.reason === "delivery_off", r);

// anonymous through the relay is still refused, verbatim
r = await call(alert, { body: { mode: "silent", via: "tap", lat: 30.5, lng: 31.5 } });
check("an anonymous call relayed is refused", r.status === 401 && r.body.sent === false && r.body.reason === "no_identity", r);
check("the anonymous refusal sends nothing", sends.length === sendsNow, sends.length);

// unlinked identity through the relay
kv.delete("sos:uid:uid-bob:chat");
r = await call(alert, { headers: BOB, body: { mode: "silent", via: "tap", lat: 30.5, lng: 31.5 } });
check("an unlinked identity relayed gets not_linked", r.body.sent === false && r.body.reason === "not_linked", r);
check("the unlinked relayed call sends nothing", sends.length === sendsNow, sends.length);

// relay breaks: never a success
relayMode = "broken";
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", lat: 30.6, lng: 31.6 } });
check("a broken relay reports a truthful failure", r.body.sent === false && r.body.reason === "relay_unavailable", r);
relayMode = "ok";

// the sending deployment never forwards
process.env.TELEGRAM_BOT_TOKEN = "TESTBOT:token";
const hitsBeforeSender = relayHits.length;
r = await call(alert, { headers: ALICE, body: { mode: "silent", via: "tap", lat: 30.7, lng: 31.7, accuracy: 9, fixTs: Date.now() } });
check("the sending deployment never forwards", relayHits.length === hitsBeforeSender, relayHits.length);
check("the sending deployment sends directly", r.body.sent === true, r);

// a store that cannot do the duplicate check must not silence the alert
for (const k of [...kv.keys()]) if (k.indexOf("sos:rl:uid-alice") === 0 || k.indexOf("sos:dedup:uid-alice") === 0) kv.delete(k);
const bodyOnce = { mode: "silent", via: "tap", lat: 30.81, lng: 31.81, accuracy: 8, fixTs: Date.now() };
storeFailRawSet = true;
const sendsBeforeStore = sends.length;
r = await call(alert, { headers: ALICE, body: bodyOnce });
check("a store error at the duplicate check still sends the alert", r.body.sent === true, r);
check("the degraded send still reaches telegram", sends.length === sendsBeforeStore + 1, sends.length);
check("the degraded send is recorded as degraded", String(kvGetRaw("sos:last:alert") || "").indexOf("dedup") !== -1, kvGetRaw("sos:last:alert"));
storeFailRawSet = false;
for (const k of [...kv.keys()]) if (k.indexOf("sos:rl:uid-alice") === 0 || k.indexOf("sos:dedup:uid-alice") === 0) kv.delete(k);

// a real duplicate is named as one
r = await call(alert, { headers: ALICE, body: bodyOnce });
check("the first clean send goes out", r.body.sent === true, r);
const sendsAfterFirst = sends.length;
r = await call(alert, { headers: ALICE, body: bodyOnce });
check("a real duplicate says duplicate", r.body.sent === false && r.body.reason === "duplicate", r);
check("the duplicate refusal sends nothing", sends.length === sendsAfterFirst, sends.length);

// the rate limit still refuses loudly
let lastRl = null;
for (let i = 0; i < 8; i++) {
  lastRl = await call(alert, { headers: ALICE, body: { mode: "loud", via: "shake", lat: 30.9 + i / 1000, lng: 31.9 + i / 1000, accuracy: 8, fixTs: Date.now() } });
}
check("the rate limit refuses after six in a minute", lastRl.body.sent === false && lastRl.body.reason === "rate_limited", lastRl);

console.log("\n" + pass + " passed, " + fail + " failed");
console.log("telegram sends during the whole run: " + sends.length);
process.exit(fail === 0 ? 0 : 1);
