// Watches the three services for the length of the show.
//
// launchd already starts a service again when it exits. This covers the other
// case, a service that is still running and has stopped answering: three
// missed checks in a row and it is started again. It also keeps the hosted
// models loaded while no iPad is asking, and writes what it sees to the read log.
import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import { execFileSync } from "node:child_process";

import { TLS, LOGS, CAPTURE, FRONT_PORT, PORTAL_PORT, VISION_PORT, LABEL, logLine } from "./lib.mjs";

const ENV_FILE = "/Users/aldopetruzzelli/Video_evaluation_module/backend/.env";
const DOMAIN = `gui/${process.getuid()}`;
const CHECK_MS = 20_000;
const MISSES = 3;
// A service just started is given this long before it is judged again.
const GRACE_MS = 60_000;
const WARM_MS = 60_000;
const REPORT_MS = 10 * 60_000;
// Set by hand. The vision reader held about 450 MB after ninety minutes today.
const RSS_LIMIT_MB = 2500;
const CAPTURE_LIMIT_MB = 8000;
const OUT_LOG_LIMIT_MB = 50;

function log(line) {
  logLine(`watch ${line}`);
  console.log(`${new Date().toISOString()} ${line}`);
}

function visionKey() {
  try {
    const m = fs.readFileSync(ENV_FILE, "utf8").match(/^\s*EMOTIV_VISION_API_KEY\s*=\s*(.*)$/m);
    return m ? m[1].trim().replace(/^(['"])(.*)\1$/, "$2") : "";
  } catch {
    return "";
  }
}

async function plain(url, headers = {}, ms = 6000) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(ms) });
    return { ok: res.ok, body: await res.text() };
  } catch {
    return { ok: false, body: "" };
  }
}

function secure(url) {
  return new Promise((resolve) => {
    let ca;
    try { ca = fs.readFileSync(path.join(TLS, "ca.crt")); } catch { resolve({ ok: false }); return; }
    const req = https.get(url, { ca, timeout: 6000, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve({ ok: res.statusCode === 200 }));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ ok: false }));
  });
}

const CHECKS = {
  vision: () => plain(`http://127.0.0.1:${VISION_PORT}/health`),
  portal: () => plain(`http://127.0.0.1:${PORTAL_PORT}/health`),
  front: () => secure(`https://127.0.0.1:${FRONT_PORT}/front/health`),
};

const state = Object.fromEntries(Object.keys(CHECKS).map((k) => [k, { misses: 0, up: null, quietUntil: Date.now() + GRACE_MS }]));

function restart(svc, why) {
  log(`${svc} restarted: ${why}`);
  try {
    execFileSync("/bin/launchctl", ["kickstart", "-k", `${DOMAIN}/${LABEL}.${svc}`], { stdio: "ignore" });
  } catch {
    log(`${svc} could not be restarted through launchd`);
  }
  state[svc].misses = 0;
  state[svc].quietUntil = Date.now() + GRACE_MS;
}

let beat = Date.now();
async function check() {
  const now = Date.now();
  // This Mac was asleep or held up: nothing answered, and nothing is at fault.
  const jumped = now - beat > CHECK_MS * 2.5;
  beat = now;
  if (jumped) {
    for (const s of Object.values(state)) { s.misses = 0; s.quietUntil = now + 20_000; }
    return;
  }
  await Promise.all(Object.entries(CHECKS).map(async ([svc, ask]) => {
    const s = state[svc];
    const { ok } = await ask();
    if (ok) {
      if (s.up === false) log(`${svc} answering again`);
      s.up = true;
      s.misses = 0;
      return;
    }
    if (Date.now() < s.quietUntil) return;
    s.misses += 1;
    if (s.up !== false) log(`${svc} is not answering`);
    s.up = false;
    if (s.misses >= MISSES) restart(svc, `${MISSES} checks in a row went unanswered`);
  }));
}

// Asking the vision reader which services it has also touches every hosted
// model, at most every two minutes, so the first read after a quiet spell is quick.
let modelsDown = "";
async function warm() {
  const key = visionKey();
  if (!key) return;
  const { ok, body } = await plain(`http://127.0.0.1:${VISION_PORT}/v1/emotiv/vision/read`, { "X-Api-Key": key }, 10_000);
  if (!ok) return;
  try {
    const models = JSON.parse(body).warm?.models || [];
    const down = models.filter((m) => !m.ok).map((m) => `${m.id} (${m.status})`).join(", ");
    const slow = models.filter((m) => m.ok && m.ms > 5000).map((m) => `${m.id} ${m.ms}ms`).join(", ");
    if (down !== modelsDown) {
      log(down ? `hosted models not answering: ${down}` : "hosted models all answering again");
      modelsDown = down;
    }
    if (slow) log(`hosted models slow to load: ${slow}`);
  } catch { /* a body this did not understand is not a model down */ }
}

function sh(cmd, args) {
  try { return execFileSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"] }).toString(); } catch { return ""; }
}

function pidOf(svc) {
  return sh("/bin/launchctl", ["print", `${DOMAIN}/${LABEL}.${svc}`]).match(/\bpid = (\d+)/)?.[1] || "";
}

/** Memory held by a service and everything it started, in MB. */
function rssMb(svc) {
  const root = pidOf(svc);
  if (!root) return 0;
  const rows = sh("/bin/ps", ["-axo", "pid=,ppid=,rss="]).trim().split("\n").map((r) => r.trim().split(/\s+/).map(Number));
  const mine = new Set([Number(root)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of rows) if (mine.has(ppid) && !mine.has(pid)) { mine.add(pid); grew = true; }
  }
  return Math.round(rows.filter(([pid]) => mine.has(pid)).reduce((n, r) => n + r[2], 0) / 1024);
}

function dirMb(dir) {
  const kb = Number(sh("/usr/bin/du", ["-sk", dir]).split(/\s+/)[0]);
  return Number.isFinite(kb) ? Math.round(kb / 1024) : 0;
}

let power = "";
let lowAt = 0;
function powerNow() {
  const out = sh("/usr/bin/pmset", ["-g", "batt"]);
  const src = /AC Power/.test(out) ? "wall power" : /Battery Power/.test(out) ? "battery" : "unknown";
  const pct = out.match(/(\d+)%/)?.[1];
  return { src, pct };
}
function watchPower() {
  const { src, pct } = powerNow();
  if (src !== power) {
    if (power) log(src === "battery" ? `power: now on BATTERY at ${pct}%. Plug this Mac in.` : `power: now on ${src}`);
    power = src;
  }
  if (src === "battery" && Number(pct) <= 25 && Date.now() - lowAt > 10 * 60_000) {
    lowAt = Date.now();
    log(`power: battery at ${pct}%. Plug this Mac in.`);
  }
}

function tidy() {
  // The oldest saved frames go first once the folder passes its limit.
  if (dirMb(CAPTURE) > CAPTURE_LIMIT_MB) {
    try {
      const files = fs.readdirSync(CAPTURE).map((f) => ({ f, t: fs.statSync(path.join(CAPTURE, f)).mtimeMs })).sort((a, b) => a.t - b.t);
      for (const { f } of files.slice(0, Math.ceil(files.length / 4))) fs.rmSync(path.join(CAPTURE, f), { force: true, recursive: true });
      log(`saved frames passed ${CAPTURE_LIMIT_MB} MB: the oldest quarter was removed`);
    } catch { /* tried again at the next report */ }
  }
  try {
    for (const f of fs.readdirSync(LOGS)) {
      if (!f.endsWith(".out.log")) continue;
      const p = path.join(LOGS, f);
      if (fs.statSync(p).size > OUT_LOG_LIMIT_MB * 1024 * 1024) fs.truncateSync(p, 0);
    }
  } catch { /* nothing to trim */ }
}

function report() {
  const { src, pct } = powerNow();
  const v = rssMb("vision");
  const p = rssMb("portal");
  const free = sh("/bin/df", ["-g", LOGS]).trim().split("\n").pop()?.split(/\s+/)[3] || "?";
  log(`report vision=${v}MB portal=${p}MB front=${rssMb("front")}MB frames=${dirMb(CAPTURE)}MB disk-free=${free}GB power=${src}${pct ? ` ${pct}%` : ""}`);
  if (v > RSS_LIMIT_MB) restart("vision", `it held ${v} MB`);
  if (p > RSS_LIMIT_MB) restart("portal", `it held ${p} MB`);
  tidy();
}

process.on("uncaughtException", (err) => log(`error ${String(err?.message || err).slice(0, 160)}`));
process.on("unhandledRejection", (err) => log(`error ${String(err?.message || err).slice(0, 160)}`));

log("watching vision, portal and front door");
power = powerNow().src;
if (power === "battery") log(`power: on BATTERY at ${powerNow().pct}%. Plug this Mac in.`);
setInterval(check, CHECK_MS);
setInterval(warm, WARM_MS);
setInterval(watchPower, 30_000);
setInterval(report, REPORT_MS);
setTimeout(warm, 5_000);
setTimeout(report, 45_000);
