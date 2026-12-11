// Every user-visible string must exist in all four languages, and every key the app asks
// for must exist. Run: node test/i18n-smoke.mjs
import fs from "node:fs";

const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");

function extractObject(needle) {
  const i = html.indexOf(needle);
  if (i === -1) throw new Error("not found: " + needle);
  const j = html.indexOf("{", i);
  let depth = 0;
  for (let k = j; k < html.length; k++) {
    if (html[k] === "{") depth++;
    else if (html[k] === "}") {
      depth--;
      if (depth === 0) return Function("return (" + html.slice(j, k + 1) + ")")();
    }
  }
  throw new Error("unbalanced: " + needle);
}

const base = extractObject("var I18N = {");
const layers = [
  ["EXTRA", extractObject("var EXTRA = {")],
  ["MORE", extractObject("var MORE = {")],
  ["MORE2", extractObject("var MORE2 = {")]
];
for (const [, obj] of layers) {
  for (const lg of Object.keys(obj)) {
    if (!base[lg]) continue;
    for (const k of Object.keys(obj[lg])) base[lg][k] = obj[lg][k];
  }
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
}

const langs = ["ar", "en", "fr", "es"];
check("four languages exist", langs.every((l) => base[l] && typeof base[l] === "object"), Object.keys(base));

const arKeys = Object.keys(base.ar);
for (const l of langs) {
  const missing = arKeys.filter((k) => base[l][k] === undefined);
  check("every key is present in " + l + " (" + arKeys.length + " keys)", missing.length === 0, missing.slice(0, 20));
  const empty = arKeys.filter((k) => typeof base[l][k] === "string" && base[l][k].trim() === "");
  check("no empty string in " + l, empty.length === 0, empty.slice(0, 20));
  const notString = arKeys.filter((k) => typeof base[l][k] !== "string");
  check("every value in " + l + " is a string", notString.length === 0, notString.slice(0, 10));
}

// keys the app actually asks for
const used = new Set();
const re = /\bt\(\s*"([A-Za-z0-9_]+)"\s*\)/g;
let m;
while ((m = re.exec(html))) used.add(m[1]);
const unknown = [...used].filter((k) => base.ar[k] === undefined);
check("every key used by t() exists (" + used.size + " used)", unknown.length === 0, unknown);

// keys built at runtime from a prefix, checked by prefix presence
for (const prefix of ["pl_", "rd_", "rdm_", "data", "nav", "dir"]) {
  const any = arKeys.some((k) => k.indexOf(prefix) === 0);
  check("prefix " + prefix + " has strings", any);
}

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
