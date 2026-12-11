// A pairing code must free its button on its own. This runs the shipped timer body
// from index.html, so the check fails if the timer is removed or stops clearing Pair.
import fs from "node:fs";

const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
const marker = html.indexOf("A pairing code must free its button by itself");
if (marker === -1) throw new Error("pairing timer not found in index.html");
const open = html.indexOf("setInterval(function () {", marker);
const close = html.indexOf("}, 5000);", open);
if (open === -1 || close === -1) throw new Error("pairing timer body not found");
const body = html.slice(open + "setInterval(function () {".length, close);
const tick = new Function("Pair", "renderTg", "setKeyed", body);

let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

// 1. an expired code, with nobody touching the screen
const expired = { code: "ABC123", until: Date.now() - 1000, busy: false };
let renders = 0, keyed = null;
tick(expired, () => { renders++; }, (id, k) => { keyed = id + ":" + k; });
check("timer clears an expired code", expired.code === "" && expired.until === 0, expired);
check("timer repaints the panel with no user action", renders === 1, renders);
check("she is told the code expired", keyed === "tgStatus:tgCodeExpired", keyed);
const startDisabled = expired.busy || (!!expired.code && Date.now() < expired.until);
check("the start button is enabled again", startDisabled === false, startDisabled);

// 2. a live code is left alone
const live = { code: "ABC123", until: Date.now() + 600000, busy: false };
renders = 0; keyed = null;
tick(live, () => { renders++; }, (id, k) => { keyed = id + ":" + k; });
check("a live code is not touched", live.code === "ABC123" && renders === 0, live);
check("a live code keeps the button disabled", (live.busy || (!!live.code && Date.now() < live.until)) === true);

// 3. no code at all: the timer stays quiet
const none = { code: "", until: 0, busy: false };
renders = 0;
tick(none, () => { renders++; }, () => {});
check("no code means no repaint", renders === 0, renders);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail ? 1 : 0);
