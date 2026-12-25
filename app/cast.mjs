// The receiver: the device as a screen the YouTube and YouTube Music apps cast to. yt-cast-receiver
// (ytcr.cjs, MIT) speaks the cast protocol; what the phone asks for is played through the add-on's
// bridge (main.go, on loopback), and yt-dlp, kept running (resolver.py), finds each video's streams.
import ytcr from "./ytcr.cjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const { default: YouTubeCastReceiver, Player, PLAYER_STATUSES } = ytcr;

const BRIDGE = `http://127.0.0.1:${process.env.YTCAST_BRIDGE}`;
const STATE = process.env.YTCAST_STATE ?? ".";
const DIAL_PORT = +(process.env.YTCAST_DIAL_PORT ?? 8009);
const NAME = process.env.YTCAST_NAME || "TECHO5";
const log = (...a) => console.log("[ytcast]", ...a);

// One name for the screen across restarts, so a phone knows it again.
const uuidFile = path.join(STATE, "uuid");
let uuid = "";
try { uuid = fs.readFileSync(uuidFile, "utf8").trim(); } catch { /* the first start */ }
if (!/^[0-9A-Za-z-]{1,64}$/.test(uuid)) {
  uuid = randomUUID();
  fs.writeFileSync(uuidFile, uuid + "\n");
}
process.env.YTCAST_UUID = uuid;

async function bridge(p, body) {
  const r = await fetch(BRIDGE + p, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p}: ${j.error ?? r.status}`);
  return j;
}

// yt-dlp kept running: one id in, one JSON line out, in order.
const resolver = spawn(process.env.YTCAST_PYTHON ?? "python3", [path.join(import.meta.dirname, "resolver.py")], { stdio: ["pipe", "pipe", "inherit"] });
resolver.on("exit", (code) => { log("the resolver stopped", code); process.exit(1); });
const answers = [];
readline.createInterface({ input: resolver.stdout }).on("line", (line) => {
  const a = answers.shift();
  if (a) a(JSON.parse(line));
});
function ytdlp(id) {
  return new Promise((done) => { answers.push(done); resolver.stdin.write(id + "\n"); });
}

// Warmed up at the start, so the first cast does not pay for loading yt-dlp and preparing YouTube's
// player; again every 6 hours, so a new player YouTube puts out is prepared before a cast needs it.
const warm = () => { const t = Date.now(); ytdlp("jNQXAC9IVRw").then((j) => log(`warmed up in ${Date.now() - t} ms${j.error ? ": " + j.error : ""}`)); };
warm();
setInterval(warm, 6 * 3600 * 1000);

// What a video is: its picture (the best H.264 up to 720p, up to 30 frames a second first: the device
// shows 30 at most) and its original sound, as YouTube's HLS media playlists. Kept 4 hours: the
// addresses last about 6.
const resolved = new Map();
const KEEP = 4 * 3600 * 1000;
async function resolve(id) {
  const t0 = Date.now();
  const j = await ytdlp(id);
  if (j.error || !j.manifest_url) { log("yt-dlp failed:", j.error ?? "no HLS"); return null; }
  const lines = (await (await fetch(j.manifest_url)).text()).split("\n");
  let best = -1, bestH = 0, bestSlow = false, group = "";
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#EXT-X-STREAM-INF:.*CODECS="avc1[^"]*".*RESOLUTION=\d+x(\d+).*AUDIO="([^"]+)"/);
    if (!m || +m[1] > 720) continue;
    const slow = parseFloat(lines[i].match(/FRAME-RATE=([\d.]+)/)?.[1] ?? "30") <= 31;
    if ((slow && !bestSlow) || (slow === bestSlow && +m[1] > bestH)) { best = i; bestH = +m[1]; bestSlow = slow; group = m[2]; }
  }
  if (best < 0) { log(id, "no H.264 up to 720p"); return null; }
  // The original sound only: YouTube adds auto-dubbed tracks ("... - dubbed-auto"), none of them
  // DEFAULT, and the first listed would be taken.
  const audio = lines.filter((l) => l.startsWith("#EXT-X-MEDIA:") && l.includes(`GROUP-ID="${group}"`));
  const original = audio.filter((l) => /NAME="[^"]*original"/.test(l));
  const track = (original.length ? original : audio.filter((l) => l.includes("DEFAULT=YES")).concat(audio))[0];
  const r = {
    title: j.title ?? id, duration: j.duration ?? 0, at: Date.now(),
    video: new URL(lines[best + 1].trim(), j.manifest_url).href,
    audio: track ? new URL(track.match(/URI="([^"]+)"/)[1], j.manifest_url).href : "",
  };
  log(`${id} "${r.title}" ${bestH}p${bestSlow ? "30" : "60"}, sound ${track?.match(/NAME="([^"]*)"/)?.[1]} of ${audio.length}, in ${Date.now() - t0} ms`);
  resolved.set(id, r);
  return r;
}
const resolving = new Map();
function resolveOnce(id) {
  const r = resolved.get(id);
  if (r && Date.now() - r.at < KEEP) return Promise.resolve(r);
  let p = resolving.get(id);
  if (!p) {
    p = resolve(id).finally(() => resolving.delete(id));
    resolving.set(id, p);
  }
  return p;
}

class DevicePlayer extends Player {
  id = ""; media = ""; duration = 0;
  state = { media: { state: "idle" }, volume: 50 };
  volume = { level: 50, muted: false };
  volumeAt = 0;

  async doPlay(video, position) {
    log(`play ${video.id} at ${position}s`);
    const r = await resolveOnce(video.id);
    if (!r) return false;
    try {
      const p = { kind: "video", url: r.video, title: r.title };
      if (r.audio) p.audio_url = r.audio;
      if (position > 0) p.start_ms = Math.round(position * 1000);
      const started = await bridge("/play", p);
      this.id = video.id; this.media = started.media; this.duration = r.duration;
    } catch (e) { log("play:", e.message); return false; }
    // What comes next in the phone's queue (or YouTube's autoplay), resolved ahead so it starts at once.
    setTimeout(() => {
      const q = this.queue.getState();
      const next = q.next ?? q.autoplay;
      if (next && next.id !== this.id) resolveOnce(next.id);
    }, 5000);
    return true;
  }
  async doPause() { return this.#act("/pause"); }
  async doResume() { return this.#act("/resume"); }
  async doStop() { this.media = ""; return this.#act("/stop"); }
  async doSeek(position) {
    log(`seek ${position}s`);
    try { await bridge("/seek", { position_ms: Math.round(position * 1000) }); return true; }
    catch (e) {
      log("seek:", e.message, "- playing it again from there");
      return this.id ? this.doPlay({ id: this.id }, position) : false;
    }
  }
  async #act(p) { try { await bridge(p, {}); return true; } catch (e) { log(p, e.message); return false; } }
  async doSetVolume(v) {
    this.volume = v; this.volumeAt = Date.now();
    bridge("/volume", { level: v.muted ? 0 : Math.round(v.level) }).catch((e) => log("volume:", e.message));
    return true;
  }
  async doGetVolume() { return this.volume; }
  async doGetPosition() {
    const m = this.state.media;
    return m.media === this.media && m.position_ms ? m.position_ms / 1000 : 0;
  }
  async doGetDuration() { return this.duration; }

  // The device's side, looked at every second: what plays (a pause or a stop on the device, the video's
  // end) and the volume.
  async poll() {
    let s;
    try { s = await bridge("/state"); } catch { return; }
    const was = this.state.media;
    this.state = s;
    const m = s.media;
    if (Date.now() - this.volumeAt > 3000 && Math.abs(s.volume - this.volume.level) >= 1) {
      this.volume = { level: Math.round(s.volume), muted: false };
      this.notifyExternalStateChange().catch(() => {});
    }
    if (!this.media || m.media !== this.media || m.state === was.state && m.media === was.media) return;
    if (m.state === "stopped") {
      this.media = "";
      if (m.reason === "ended") { log("ended: the next"); this.next().catch(() => {}); }
      else if (m.reason !== "replaced") this.notifyExternalStateChange(PLAYER_STATUSES.STOPPED).catch(() => {});
    } else if (m.state === "paused" && this.status === PLAYER_STATUSES.PLAYING) {
      this.notifyExternalStateChange(PLAYER_STATUSES.PAUSED).catch(() => {});
    } else if (m.state === "playing" && this.status === PLAYER_STATUSES.PAUSED) {
      this.notifyExternalStateChange(PLAYER_STATUSES.PLAYING).catch(() => {});
    }
  }
}

const player = new DevicePlayer();
try { const s = await bridge("/state"); player.state = s; player.volume = { level: Math.round(s.volume), muted: false }; } catch { /* later */ }
setInterval(() => player.poll(), 1000);
// A TV tells the phone where it is every few seconds while it plays: without it the phone's progress
// bar spins (yt-cast-receiver issue #11).
setInterval(() => {
  if (player.status === PLAYER_STATUSES.PLAYING) player.notifyExternalStateChange().catch(() => {});
}, 5000);

const receiver = new YouTubeCastReceiver(player, {
  device: { name: NAME, screenName: NAME, brand: "TECHO5", model: "Smart Display" },
  dial: { port: DIAL_PORT },
  // No store: a phone finds the screen over DIAL and pairs on each launch, and node-persist in the bundle
  // writes before it has set itself up.
  dataStore: false,
  logLevel: "debug", // while it is new: what the phone sends is in the log
});
receiver.on("senderConnect", (s) => log(`connected: ${s.name}`));
receiver.on("senderDisconnect", (s) => log(`disconnected: ${s.name}`));
receiver.on("error", (e) => log("error", e));
await receiver.start();
await bridge("/dial", { port: DIAL_PORT, path: "/ytcr/ssdp/device-desc.xml", uuid });
log(`"${NAME}" is on the network to cast to`);
const shutdown = async () => { try { await receiver.stop(); } catch { /* going anyway */ } process.exit(0); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
