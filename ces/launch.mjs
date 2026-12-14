// Runs the Emotiv camera check on this Mac for the length of the show.
//
//   node launch.mjs install   write the launch agents and start everything
//   node launch.mjs status    what is up, where the iPads go, power, models
//   node launch.mjs restart   stop and start everything
//   node launch.mjs stop      stop everything and remove the launch agents
//
//   node launch.mjs vision    (run by its launch agent) the vision reader
//   node launch.mjs portal    (run by its launch agent) the Emotiv portal
//
// Keys are read from the gitignored backend/.env at start and are never written here.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

import { ROOT, TLS, LOGS, CAPTURE, FRONT_PORT, PORTAL_PORT, VISION_PORT, LABEL, SERVICES, links } from "./lib.mjs";

const NODE = "/opt/homebrew/bin/node";
const ENV_FILE = "/Users/aldopetruzzelli/Video_evaluation_module/backend/.env";
const VISION_DIR = "/Users/aldopetruzzelli/.cursor/worktrees/comer-rokid-demo/ces-live/backend";
const PORTAL_ROOT = "/Users/aldopetruzzelli/.cursor/worktrees/Video_evaluation_module/emotiv-live";
const AGENTS = path.join(os.homedir(), "Library", "LaunchAgents");
const DOMAIN = `gui/${process.getuid()}`;
// Six days: the sign-in on an iPad outlasts a four-day show and its setup day.
const SIGN_IN_SEC = 6 * 24 * 3600;

function keys() {
  const out = {};
  for (const raw of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = raw.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

function need(env, names) {
  const missing = names.filter((n) => !env[n]);
  if (missing.length) {
    console.error(`backend/.env is missing ${missing.join(", ")}`);
    process.exit(78);
  }
}

/** Become the service: its settings, its folder, its code, in this one process.
 *  launchd then watches the server itself, with nothing in between to outlive it. */
async function become(dir, entry, env) {
  Object.assign(process.env, env);
  process.chdir(dir);
  process.argv[1] = path.join(dir, entry);
  await import(pathToFileURL(path.join(dir, entry)).href);
}

async function vision() {
  const k = keys();
  need(k, ["ROBOFLOW_API_KEY", "EMOTIV_VISION_API_KEY", "GEMINI_API_KEY"]);
  fs.mkdirSync(CAPTURE, { recursive: true });
  await become(VISION_DIR, "server.js", {
    APP_PROFILE: "emotiv",
    BACKEND_PORT: String(VISION_PORT),
    EMOTIV_SEAT_ENABLED: "1",
    EMOTIV_FRAME_READ_SEAT_MODEL_ID: "dakkota-seat-ipad/2",
    EMOTIV_FRAME_READ_SEAT_CROP: "tight",
    EMOTIV_FRAME_READ_SAVE_DIR: CAPTURE,
    ROBOFLOW_API_KEY: k.ROBOFLOW_API_KEY,
    EMOTIV_BACKEND_API_KEY: k.EMOTIV_VISION_API_KEY,
    GEMINI_API_KEY: k.GEMINI_API_KEY,
    EMOTIV_GEMINI_API_KEY: k.GEMINI_API_KEY,
  });
}

async function portal() {
  need(keys(), ["ROBOFLOW_API_KEY", "EMOTIV_VISION_API_KEY", "GEMINI_API_KEY", "AUTH_TOKEN_SECRET", "EMOTIV_AUTH_EMAIL", "EMOTIV_AUTH_PASSWORD_HASH"]);
  // No file watcher: an edit in the worktree does not restart the show.
  await become(path.join(PORTAL_ROOT, "backend"), "src/server.ts", {
    DOTENV_CONFIG_PATH: ENV_FILE,
    PORT: String(PORTAL_PORT),
    HOST: "127.0.0.1",
    // The front door shows the portal this origin for every iPad, whatever address it came in on.
    ALLOWED_ORIGINS: `http://127.0.0.1:${PORTAL_PORT}`,
    EMOTIV_VISION_URL: `http://127.0.0.1:${VISION_PORT}`,
    AUTH_TOKEN_TTL_SEC: String(SIGN_IN_SEC),
    // This run is Emotiv: the portal does not reach for the Comer line database.
    MES_MSSQL_HOST: "",
  });
}

// ── launch agents ────────────────────────────────────────────────────────

const PROGRAM = {
  awake: ["/usr/bin/caffeinate", "-i", "-s", "-m"],
  vision: [NODE, path.join(ROOT, "launch.mjs"), "vision"],
  // The portal is TypeScript, so its loader is registered before anything runs.
  portal: [NODE, "--import", pathToFileURL(path.join(PORTAL_ROOT, "node_modules/tsx/dist/loader.mjs")).href, path.join(ROOT, "launch.mjs"), "portal"],
  front: [NODE, path.join(ROOT, "front.mjs")],
  watch: [NODE, path.join(ROOT, "watch.mjs")],
};

const plistPath = (svc) => path.join(AGENTS, `${LABEL}.${svc}.plist`);

function plist(svc) {
  const args = PROGRAM[svc].map((a) => `    <string>${a}</string>`).join("\n");
  const out = path.join(LOGS, `${svc}.out.log`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}.${svc}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key><string>${ROOT}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>${os.homedir()}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${out}</string>
  <key>StandardErrorPath</key><string>${out}</string>
</dict>
</plist>
`;
}

function ctl(args, quiet = true) {
  try {
    return execFileSync("/bin/launchctl", args, { stdio: ["ignore", "pipe", "pipe"] }).toString();
  } catch (err) {
    if (!quiet) console.error(String(err.stderr || err.message).trim());
    return null;
  }
}

function stop() {
  for (const svc of [...SERVICES].reverse()) {
    ctl(["bootout", `${DOMAIN}/${LABEL}.${svc}`]);
    fs.rmSync(plistPath(svc), { force: true });
  }
}

function install() {
  fs.mkdirSync(LOGS, { recursive: true });
  fs.mkdirSync(CAPTURE, { recursive: true });
  fs.mkdirSync(AGENTS, { recursive: true });
  for (const svc of SERVICES) {
    ctl(["bootout", `${DOMAIN}/${LABEL}.${svc}`]);
    fs.writeFileSync(plistPath(svc), plist(svc));
  }
  for (const svc of SERVICES) {
    // A bootout takes a moment to finish, and a bootstrap before it has is refused.
    let ok = false;
    for (let i = 0; i < 10 && !ok; i += 1) {
      ok = ctl(["bootstrap", DOMAIN, plistPath(svc)]) !== null;
      if (!ok) execFileSync("/bin/sleep", ["0.5"]);
    }
    console.log(`${ok ? "started" : "DID NOT START"}  ${svc}`);
  }
}

// ── status ───────────────────────────────────────────────────────────────

async function get(url, opts = {}) {
  if (url.startsWith("https:")) {
    return new Promise((resolve) => {
      const req = https.get(url, { ca: fs.readFileSync(path.join(TLS, "ca.crt")), timeout: 5000 }, (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ ok: res.statusCode === 200, body }));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve({ ok: false, body: "" }));
    });
  }
  try {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(8000) });
    return { ok: res.ok, body: await res.text() };
  } catch {
    return { ok: false, body: "" };
  }
}

async function status() {
  const k = keys();
  for (const svc of SERVICES) {
    const out = ctl(["print", `${DOMAIN}/${LABEL}.${svc}`]) || "";
    const pid = out.match(/\bpid = (\d+)/)?.[1];
    const runs = out.match(/\bruns = (\d+)/)?.[1];
    console.log(`${svc.padEnd(7)} ${pid ? `running  pid ${pid}` : out ? "loaded, not running" : "not installed"}${runs ? `  starts ${runs}` : ""}`);
  }
  const [v, p, f] = await Promise.all([
    get(`http://127.0.0.1:${VISION_PORT}/v1/emotiv/vision/read`, { headers: { "X-Api-Key": k.EMOTIV_VISION_API_KEY || "" } }),
    get(`http://127.0.0.1:${PORTAL_PORT}/health`),
    get(`https://127.0.0.1:${FRONT_PORT}/front/health`),
  ]);
  console.log("");
  console.log(`vision reader answers   ${v.ok ? "yes" : "NO"}`);
  console.log(`portal answers          ${p.ok ? "yes" : "NO"}`);
  console.log(`front door answers      ${f.ok ? "yes" : "NO"}`);
  try {
    const warm = JSON.parse(v.body).warm;
    if (warm?.at) {
      console.log("");
      console.log(`models, touched ${Math.round((Date.now() - warm.at) / 1000)}s ago`);
      for (const m of warm.models) console.log(`  ${m.ok ? "ok " : "NO "} ${String(m.ms).padStart(5)}ms  ${m.id}`);
    }
  } catch { /* no warm-up yet */ }
  console.log("");
  console.log("iPads open");
  for (const l of links()) console.log(`  ${l}`);
  console.log("");
  try {
    console.log(execFileSync("/usr/bin/pmset", ["-g", "batt"]).toString().trim());
    const held = execFileSync("/usr/bin/pmset", ["-g", "assertions"]).toString();
    console.log(`idle sleep held off     ${/PreventUserIdleSystemSleep\s+1/.test(held) ? "yes" : "NO"}`);
  } catch { /* pmset is always there */ }
}

const what = process.argv[2];
if (what === "vision") await vision();
else if (what === "portal") await portal();
else if (what === "install") install();
else if (what === "stop") stop();
else if (what === "restart") { stop(); install(); }
else if (what === "status") await status();
else {
  console.log("node launch.mjs install | status | restart | stop");
  process.exit(64);
}
