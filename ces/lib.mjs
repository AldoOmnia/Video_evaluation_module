// Shared by the front door, the watchdog and the launcher.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export const ROOT = path.join(os.homedir(), "emotiv-ces");
export const TLS = path.join(ROOT, "tls");
export const LOGS = path.join(ROOT, "logs");
export const CAPTURE = path.join(ROOT, "capture");
export const READS = path.join(LOGS, "reads.log");

export const FRONT_PORT = 3001;
export const PORTAL_PORT = 3011;
export const VISION_PORT = 3199;

// The address the iPads open, at this test and at the show. It is kept even
// when this Mac also has some other address, and it is read from show.json
// so the saved setting and the running service are the same address.
const SHOW_FALLBACK = "192.168.0.165";
export function showIp() {
  try {
    const ip = JSON.parse(fs.readFileSync(path.join(ROOT, "show.json"), "utf8")).ip;
    if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(String(ip))) return String(ip);
  } catch { /* show.json is written next to this file */ }
  return SHOW_FALLBACK;
}

export const LABEL = "com.daedalusiq.emotiv-ces";
export const SERVICES = ["awake", "vision", "portal", "front", "watch"];

const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** One line in the read log. A new day starts a new file; the old one keeps its date. */
export function logLine(line) {
  try {
    fs.mkdirSync(LOGS, { recursive: true });
    let was = null;
    try { was = day(fs.statSync(READS).mtime); } catch { /* no file yet */ }
    if (was && was !== day(new Date())) {
      try { fs.renameSync(READS, path.join(LOGS, `reads-${was}.log`)); } catch { /* the other writer moved it first */ }
    }
    fs.appendFileSync(READS, `${new Date().toISOString()} ${line}\n`);
  } catch { /* A line that could not be written is not a failed read. */ }
}

/** The show address first, then any other address this Mac has right now. */
export function addresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) out.push(a.address);
    }
  }
  return [showIp(), ...[...new Set(out)].filter((ip) => ip !== showIp()).sort()];
}

/** The name this Mac answers to on the local network, or "". */
export function localName() {
  try {
    const name = execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return name ? `${name}.local` : "";
  } catch {
    return "";
  }
}

/** Where an iPad opens the camera check, one line per way in. */
export function links() {
  return [...addresses(), localName()].filter(Boolean).map((h) => `https://${h}:${FRONT_PORT}/live/`);
}
