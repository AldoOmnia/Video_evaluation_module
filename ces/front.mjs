// The one way in for the iPads: HTTPS on every address this Mac has, in front
// of the Emotiv portal. It writes one line per read, refuses the Comer pages,
// and reissues its own certificate when this Mac's address changes, so moving
// from Wi-Fi to a cable needs nothing done on the iPads.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

import { TLS, FRONT_PORT, PORTAL_PORT, addresses, localName, links, logLine } from "./lib.mjs";

const CA_CRT = path.join(TLS, "ca.crt");
const CA_KEY = path.join(TLS, "ca.key");
const CRT = path.join(TLS, "server.crt");
const KEY = path.join(TLS, "server.key");
// The portal lets its own address in, so that is the origin it is shown.
const PORTAL_ORIGIN = `http://127.0.0.1:${PORTAL_PORT}`;

function log(line) {
  logLine(line);
  console.log(`${new Date().toISOString()} ${line}`);
}

// ── the certificate follows the address ──────────────────────────────────

function wanted() {
  return { ips: addresses(), name: localName() };
}

function covers({ ips, name }) {
  try {
    const cert = new crypto.X509Certificate(fs.readFileSync(CRT));
    const san = cert.subjectAltName || "";
    if (new Date(cert.validTo).getTime() - Date.now() < 36 * 3600 * 1000) return false;
    const entries = new Set(san.split(/,\s*/).map((s) => s.trim().toLowerCase()).filter(Boolean));
    return (
      ips.every((ip) => entries.has(`ip address:${ip.toLowerCase()}`)) &&
      (!name || entries.has(`dns:${name.toLowerCase()}`))
    );
  } catch {
    return false;
  }
}

function issue({ ips, name }) {
  const ext = path.join(TLS, "server.ext");
  const csr = path.join(TLS, "server.csr");
  const next = path.join(TLS, "server.next.crt");
  const san = [...ips.map((ip) => `IP:${ip}`), "IP:127.0.0.1", "DNS:localhost", name ? `DNS:${name}` : ""].filter(Boolean).join(",");
  fs.writeFileSync(ext, [
    "authorityKeyIdentifier=keyid,issuer",
    "basicConstraints=CA:FALSE",
    "keyUsage=digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth",
    `subjectAltName=${san}`,
    "",
  ].join("\n"));
  const quiet = { stdio: ["ignore", "pipe", "pipe"] };
  execFileSync("/usr/bin/openssl", ["req", "-new", "-key", KEY, "-subj", "/CN=Emotiv camera check", "-out", csr], quiet);
  execFileSync("/usr/bin/openssl", [
    "x509", "-req", "-in", csr, "-CA", CA_CRT, "-CAkey", CA_KEY, "-CAcreateserial",
    "-out", next, "-days", "30", "-sha256", "-extfile", ext,
  ], quiet);
  fs.renameSync(next, CRT);
}

function context() {
  return { cert: fs.readFileSync(CRT), key: fs.readFileSync(KEY) };
}

let known = "";
function follow(server) {
  const now = wanted();
  const seen = [...now.ips, now.name].join(" ");
  if (!covers(now)) {
    try {
      issue(now);
      if (server) server.setSecureContext(context());
      log(`certificate reissued for ${seen || "no address"}`);
    } catch (err) {
      log(`certificate could not be reissued (${String(err?.message || err).split("\n")[0].slice(0, 120)})`);
    }
  }
  if (seen !== known) {
    known = seen;
    log(now.ips.length ? `address ${links().join("  ")}` : "address none: this Mac is on no network");
  }
}

// ── what is refused ──────────────────────────────────────────────────────

// Pages and APIs that belong to the Comer platform. This run is Emotiv.
const COMER = [
  "/welcome", "/knowledge", "/reports", "/reshim", "/settings", "/vision-cases", "/synthetic-pov",
  "/query", "/shared-data", "/api/mes", "/api/reshim", "/api/line", "/api/kb", "/api/spec", "/api/brain",
  "/api/eval", "/api/assist", "/api/pov", "/api/worldlabs", "/api/usage", "/api/dev", "/station1-mesh-align.json",
];
function comerPath(p) {
  if (p.startsWith("/lab/assets")) return false;
  if (p === "/lab" || p.startsWith("/lab/")) return true;
  return COMER.some((c) => p === c || p.startsWith(`${c}/`));
}

// ── one line per read ────────────────────────────────────────────────────

function summarize(p, buf) {
  if (!p.startsWith("/api/emotiv/live")) return "";
  try {
    const j = JSON.parse(buf.toString("utf8"));
    if (!j || typeof j !== "object" || Array.isArray(j.services)) return "";
    const models = Array.isArray(j.models) ? j.models.join("|") : "";
    const boxes = Array.isArray(j.boxes) ? j.boxes.length : "";
    const bolts = Array.isArray(j.bolts)
      ? ` bolts=${j.bolts.map((b) => (typeof b === "string" ? b : b?.call || "?")).join(",") || "none"}`
      : "";
    const said = j.headline ? ` said="${String(j.headline).slice(0, 60)}"` : "";
    return ` ok=${j.ok === true} reason=${j.reason || "-"} verdict=${j.verdict || "-"} modelMs=${j.latencyMs ?? "-"} boxes=${boxes}${bolts}${said} models=${models || "-"}`;
  } catch {
    return " body-unparsed";
  }
}

const upstream = new http.Agent({ keepAlive: true, maxSockets: 64, keepAliveMsecs: 15_000 });

function handle(req, res) {
  const started = Date.now();
  const p = (req.url || "/").split("?")[0];
  const who = (req.socket.remoteAddress || "").replace("::ffff:", "");

  if (p === "/front/health") {
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ ok: true, links: links() }));
    return;
  }
  if (comerPath(p)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("This run is Emotiv only.");
    log(`${req.method} ${p} refused from=${who}`);
    return;
  }

  const bytes = Number(req.headers["content-length"] || 0);
  let bodyAt = 0;
  req.on("end", () => { bodyAt = Date.now(); });

  let settled = false;
  let note = "";
  const finish = (how) => {
    if (settled) return;
    settled = true;
    const total = Date.now() - started;
    const upload = bodyAt ? bodyAt - started : 0;
    const server = bodyAt ? Math.max(0, Date.now() - bodyAt) : total;
    // Quiet for the pages and their files. Every read and every failure is written.
    if (how === "200" && !p.startsWith("/api/")) return;
    if (how === "304") return;
    log(`${req.method} ${p} ${how} upload=${upload}ms server=${server}ms total=${total}ms bytes=${bytes} from=${who}${note}`);
  };

  const headers = { ...req.headers };
  if (headers.origin) headers.origin = PORTAL_ORIGIN;

  const up = http.request(
    { host: "127.0.0.1", port: PORTAL_PORT, method: req.method, path: req.url, headers, agent: upstream, timeout: 45_000 },
    (got) => {
      const chunks = [];
      let n = 0;
      got.on("data", (c) => { n += c.length; if (n <= 64_000) chunks.push(c); });
      got.on("end", () => { note = summarize(p, Buffer.concat(chunks)); });
      res.writeHead(got.statusCode || 502, got.headers);
      got.pipe(res);
    },
  );
  up.on("timeout", () => {
    up.destroy();
    if (!res.headersSent) {
      res.writeHead(504, { "content-type": "text/plain; charset=utf-8" });
      res.end("The camera service did not answer in time.");
    } else {
      res.end();
    }
    finish("portal-timeout");
  });
  up.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      res.end("The camera service is starting. This page tries again by itself.");
    } else {
      res.end();
    }
    finish("portal-down");
  });
  res.on("finish", () => finish(String(res.statusCode || 0)));
  res.on("close", () => { if (!res.writableEnded) { up.destroy(); finish("ipad-closed"); } });
  req.pipe(up);
}

follow(null);
const server = https.createServer(context(), handle);
// A frame that never finishes arriving is the link, and it is let go.
server.requestTimeout = 30_000;
server.headersTimeout = 20_000;
server.keepAliveTimeout = 65_000;

// Resets arrive in bursts when an iPad leaves the network. One line a burst.
let resets = 0;
server.on("clientError", (err, socket) => {
  resets += 1;
  socket.destroy();
  void err;
});
setInterval(() => {
  if (!resets) return;
  log(`ipad-reset x${resets}`);
  resets = 0;
}, 5_000);

setInterval(() => follow(server), 10_000);

// A clock that jumps means this Mac was asleep or held up, and nothing was
// answered in between. Written so a gap in the reads can be told from a slow model.
let beat = Date.now();
setInterval(() => {
  const now = Date.now();
  if (now - beat > 6_000) log(`paused ${Math.round((now - beat) / 1000)}s: this Mac was asleep or held up, and answered nothing in that time`);
  beat = now;
}, 1_000);

process.on("uncaughtException", (err) => {
  log(`front error ${String(err?.message || err).slice(0, 160)}`);
});

server.listen(FRONT_PORT, "0.0.0.0", () => {
  log(`front door up on port ${FRONT_PORT}`);
});
