// Calls the REAL store, through the deployed operator health check, with the exact command
// the alert path uses for its duplicate check. This is the test the synthetic suite could
// not be: it fails if the store rejects the command, whatever the mock believes.
// Run: OPS=<operator secret> node test/store-live.mjs [base-url]
const BASE = process.argv[2] || process.env.BASE || "https://sos-global.vercel.app";
const OPS = process.env.OPS || "";
if (!OPS) { console.log("FAIL  no operator secret in OPS"); process.exit(1); }

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log("PASS  " + name); }
  else { fail++; console.log("FAIL  " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
}

const r = await fetch(BASE + "/api/diag", { headers: { "x-operator-secret": OPS } });
check("the operator check answers 200", r.status === 200, r.status);
const d = await r.json().catch(() => null);
check("the store host is reported", !!(d && d.store_probe && d.store_probe.host), d && d.store_probe);
const ops = (d && d.store_probe && d.store_probe.ops) || [];
const byName = {};
for (const o of ops) byName[o.op] = o;

check("the store answers ping", byName.ping && byName.ping.status === 200, byName.ping);
check("the duplicate command is accepted", byName.raw_set_nx_first && byName.raw_set_nx_first.status === 200 && byName.raw_set_nx_first.body.indexOf("OK") !== -1, byName.raw_set_nx_first);
check("the second identical duplicate command is refused as a duplicate", byName.raw_set_nx_second && byName.raw_set_nx_second.status === 200 && byName.raw_set_nx_second.body.indexOf("null") !== -1, byName.raw_set_nx_second);
check("a duplicate key shaped like the real one is accepted", byName.raw_set_nx_pipe_key && byName.raw_set_nx_pipe_key.status === 200 && byName.raw_set_nx_pipe_key.body.indexOf("OK") !== -1, byName.raw_set_nx_pipe_key);
check("the query form the store rejects is still rejected (so the fix stays meaningful)", byName.q_nx_true_only && byName.q_nx_true_only.status === 400, byName.q_nx_true_only);

console.log("\n" + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
