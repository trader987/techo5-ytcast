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
// Every line, the receiver's too, says when (seconds since the add-on started): how long a cast takes
// is read from the log.
for (const k of ["log", "info", "debug", "warn", "error"]) {
  const f = console[k].bind(console);
  console[k] = (...a) => f((performance.now() / 1000).toFixed(2), ...a);
}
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

// YouTube's player API asked directly, as its visionOS app asks it: one request (about 0.1 s) gives the
// HLS stream and the sound alone, and that app needs no puzzle solved (yt-dlp asks it the same way,
// but took 2.5 s a video on the device to do it). It wants a visitor id, fetched once and kept.
const VISION_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
const VISION = { clientName: "VISIONOS", clientVersion: "1.02", deviceMake: "Apple", deviceModel: "RealityDevice17,1",
  userAgent: VISION_UA, osName: "visionOS", osVersion: "26.5.23O471" };
let visitor = null, visitorAt = 0;
async function visitorID() {
  if (visitor && Date.now() - visitorAt < 6 * 3600 * 1000) return visitor;
  const t = await (await fetch("https://www.youtube.com/sw.js_data", { headers: { "User-Agent": VISION_UA }, signal: AbortSignal.timeout(10000) })).text();
  visitor = t.match(/"(Cg[t-z][A-Za-z0-9_%-]{10,})"/)?.[1] ?? null;
  visitorAt = Date.now();
  return visitor;
}
async function vision(id) {
  const vd = await visitorID();
  if (!vd) throw new Error("no visitor id");
  const r = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST", signal: AbortSignal.timeout(10000),
    headers: { "Content-Type": "application/json", "User-Agent": VISION_UA, "X-YouTube-Client-Name": "101",
      "X-YouTube-Client-Version": VISION.clientVersion, "X-Goog-Visitor-Id": vd, Origin: "https://www.youtube.com" },
    body: JSON.stringify({ context: { client: { ...VISION, visitorData: vd } }, videoId: id, contentCheckOk: true, racyCheckOk: true }),
  });
  const j = await r.json();
  const sd = j.streamingData;
  if (j.playabilityStatus?.status !== "OK" || !sd?.hlsManifestUrl) {
    if (j.playabilityStatus?.status === "LOGIN_REQUIRED") visitor = null; // a fresh one next time
    throw new Error(`${j.playabilityStatus?.status} ${j.playabilityStatus?.reason ?? ""}`.trim());
  }
  const m4a = (sd.adaptiveFormats ?? []).filter((f) => f.itag === 140 && f.url)
    .sort((a, b) => (b.audioTrack?.audioIsDefault ?? true) - (a.audioTrack?.audioIsDefault ?? true));
  const v = j.videoDetails ?? {};
  return { title: v.title, duration: +v.lengthSeconds || 0, artist: v.author, manifest_url: sd.hlsManifestUrl, audio_url: m4a[0]?.url };
}

// yt-dlp, kept running once needed: one id in, one JSON line out, in order. Only for a video the
// visionOS request says nothing for; started on the first, so the device does not hold Python otherwise.
let resolver = null;
const answers = [];
function ytdlp(id) {
  if (!resolver) {
    resolver = spawn(process.env.YTCAST_PYTHON ?? "python3", [path.join(import.meta.dirname, "resolver.py")], { stdio: ["pipe", "pipe", "inherit"] });
    resolver.on("exit", (code) => { log("the resolver stopped", code); resolver = null; for (const a of answers.splice(0)) a({ error: "the resolver stopped" }); });
    readline.createInterface({ input: resolver.stdout }).on("line", (line) => { answers.shift()?.(JSON.parse(line)); });
  }
  return new Promise((done) => { answers.push(done); resolver.stdin.write(id + "\n"); });
}
async function lookup(id) {
  try {
    return await vision(id);
  } catch (e) {
    log(`${id}: the visionOS request failed (${e.message}), asking yt-dlp`);
    return ytdlp(id);
  }
}
visitorID().then((v) => log(v ? "visitor id ready" : "no visitor id yet"), (e) => log("visitor id:", e.message));

// What a video is: its picture (the best H.264 up to 720p, up to 30 frames a second first: the device
// shows 30 at most) and its original sound, as YouTube's HLS media playlists. Kept 4 hours: the
// addresses last about 6.
const resolved = new Map();
const KEEP = 4 * 3600 * 1000;
// avcProfile is ffmpeg's name for an H.264 profile from an HLS CODECS entry ("avc1.4D401F": Main).
function avcProfile(codec) {
  const m = codec.match(/^avc1\.([0-9A-Fa-f]{2})([0-9A-Fa-f]{2})/);
  if (!m) return "";
  const idc = parseInt(m[1], 16), flags = parseInt(m[2], 16);
  return { 66: flags & 0x40 ? "Constrained Baseline" : "Baseline", 77: "Main", 88: "Extended", 100: "High" }[idc] ?? "";
}

async function resolve(id, music) {
  const t0 = Date.now();
  const j = await lookup(id);
  // Music needs its sound alone, which the player's answer has: the HLS playlist is not fetched.
  if (music && !j.error && j.audio_url) {
    const r = { title: j.title ?? id, artist: j.artist ?? "", duration: j.duration ?? 0, at: Date.now(), m4a: j.audio_url, video: "", audio: "" };
    log(`${id} "${r.title}", its sound alone, in ${Date.now() - t0} ms`);
    resolved.set(id + "|music", r);
    return r;
  }
  if (j.error || !j.manifest_url) { log("no stream:", j.error ?? "no HLS"); return null; }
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
    title: j.title ?? id, artist: j.artist ?? "", duration: j.duration ?? 0, at: Date.now(), m4a: j.audio_url ?? "",
    video: new URL(lines[best + 1].trim(), j.manifest_url).href,
    audio: track ? new URL(track.match(/URI="([^"]+)"/)[1], j.manifest_url).href : "",
  };
  // What the picture is, as the playlist says: the device starts it without asking (media.play stream).
  const inf = lines[best], codecs = inf.match(/CODECS="([^"]*)"/)?.[1].split(",") ?? [];
  const size = inf.match(/RESOLUTION=(\d+)x(\d+)/), fps = parseFloat(inf.match(/FRAME-RATE=([\d.]+)/)?.[1] ?? "0");
  if (size && fps > 0) {
    r.stream = { codec: "h264", profile: avcProfile(codecs.find((c) => c.startsWith("avc1")) ?? ""), width: +size[1], height: +size[2], fps,
      duration_ms: Math.round((j.duration ?? 0) * 1000), audio_codec: r.audio || codecs.some((c) => c.startsWith("mp4a")) ? "aac" : "" };
    if (!r.stream.profile) delete r.stream.profile;
  }
  log(`${id} "${r.title}" ${bestH}p${bestSlow ? "30" : "60"}, sound ${track?.match(/NAME="([^"]*)"/)?.[1]} of ${audio.length}, in ${Date.now() - t0} ms`);
  resolved.set(id, r);
  return r;
}
const resolving = new Map();
function resolveOnce(id, music = false) {
  const r = resolved.get(id) ?? (music ? resolved.get(id + "|music") : undefined);
  if (r && Date.now() - r.at < KEEP) return Promise.resolve(r);
  const key = music ? id + "|music" : id;
  let p = resolving.get(key) ?? (music ? resolving.get(id) : undefined);
  if (!p) {
    p = resolve(id, music).finally(() => resolving.delete(key));
    resolving.set(key, p);
  }
  return p;
}

// YTCAST_RESOLVE=<id> resolves one video, says what it found and stops: for trying it by hand.
if (process.env.YTCAST_RESOLVE) {
  const r = await resolveOnce(process.env.YTCAST_RESOLVE);
  process.stdout.write(JSON.stringify(r) + "\n");
  process.exit(r ? 0 : 1);
}

class DevicePlayer extends Player {
  id = ""; media = ""; duration = 0;
  // Whether the phone's queue is YouTube Music's. The YouTube Music app casts through the YouTube
  // session (theme "cl", like the YouTube app), so the session does not say; its setPlaylist does: a
  // videoEntry with serializedMdxMetadata, and player params carrying YouTube Music's field ("igYd").
  // Kept for the queue until the next setPlaylist.
  music = false;
  constructor() {
    super();
    const q = this.queue, update = q.updateByMessage.bind(q);
    q.updateByMessage = (message, client) => {
      if (message?.name === "setPlaylist") {
        const p = message.payload ?? {};
        this.music = client?.key === "YTMUSIC" || /serializedMdxMetadata/.test(p.videoEntry ?? "") || /igYd/.test(p.playerParams ?? "");
        log(`queue from ${this.music ? "YouTube Music" : "YouTube"}`);
      }
      return update(message, client);
    };
    // The queue's neighbours arrive behind the play (ytcr.cjs, __ytcastRefreshBehind): then the phone is
    // told (its previous and next buttons), and what comes next is resolved ahead so it starts at once.
    q.on("ytcastRefreshed", () => {
      this.notifyExternalStateChange().catch(() => {});
      const s = q.getState();
      const next = s.next ?? s.autoplay;
      if (next && next.id !== this.id) resolveOnce(next.id, this.music);
    });
    q.on("ytcastRefreshFailed", (e) => log("the queue's neighbours:", e?.message ?? e));
  }

  // skip is next or previous, from the device or a track's end: while the queue is still asking YouTube
  // what neighbours the video has, the receiver ignores both, so it waits for that (a few seconds at most).
  async skip(command) {
    if (this.queue.isUpdating) {
      await new Promise((done) => {
        const t = setTimeout(done, 6000);
        this.queue.once("ytcastRefreshed", () => { clearTimeout(t); done(); });
      });
    }
    return command === "previous" ? this.previous() : this.next();
  }
  state = { media: { state: "idle" }, volume: 50 };
  volume = { level: 50, muted: false };
  volumeAt = 0;

  async doPlay(video, position) {
    log(`play ${video.id} at ${position}s`);
    // A skip is the receiver's stop, then play: the stop held back (doStop) is dropped, so the device
    // takes the play as the queue's next track, over what still plays.
    clearTimeout(this.stopping); this.stopping = null;
    this.asked = Date.now();
    const r = await resolveOnce(video.id, this.music || video.client?.key === "YTMUSIC");
    if (!r) return false;
    try {
      // YouTube Music is music: its sound alone on the speaker, shown in the strip under the clock as
      // the radio and AirPlay are, with no picture. YouTube's own videos play full screen.
      const music = (this.music || video.client?.key === "YTMUSIC") && (r.m4a || r.audio);
      const p = music
        ? { kind: "audio", url: r.m4a || r.audio, title: r.title, artist: r.artist.replace(/ - Topic$/, ""), skip: true }
        : { kind: "video", url: r.video, title: r.title, ...(r.stream ? { stream: r.stream } : {}) };
      if (!music && r.audio) p.audio_url = r.audio;
      if (position > 0) p.start_ms = Math.round(position * 1000);
      const started = await bridge("/play", p);
      this.id = video.id; this.client = video.client; this.media = started.media; this.duration = r.duration;
      this.heard = false; // measured from here on, on the new media (not the one it replaces)
      log(`${music ? "audio" : "video"} ${video.id} from ${video.client?.name ?? "?"}`);
    } catch (e) { log("play:", e.message); return false; }
    return true;
  }
  async doPause() { return this.#act("/pause"); }
  async doResume() { return this.#act("/resume"); }
  // doStop is held back a moment: the receiver stops before every next and previous, and a play that
  // follows at once replaces what plays instead (doPlay). A stop of its own goes through after it.
  async doStop() {
    clearTimeout(this.stopping);
    this.stopping = setTimeout(() => { this.stopping = null; this.media = ""; this.#act("/stop"); }, 1500);
    return true;
  }
  async doSeek(position) {
    log(`seek ${position}s`);
    try { await bridge("/seek", { position_ms: Math.round(position * 1000) }); return true; }
    catch (e) {
      log("seek:", e.message, "- playing it again from there");
      return this.id ? this.doPlay({ id: this.id, client: this.client }, position) : false;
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
    // Next and previous pressed on the device (the strip's swipe, voice, Home Assistant): the phone's
    // queue moves, as from its own buttons.
    for (const sk of s.skips ?? []) {
      if (sk.media !== this.media) continue;
      log(`${sk.command} from the device`);
      this.skip(sk.command).catch((e) => log(sk.command + ":", e.message));
    }
    if (Date.now() - this.volumeAt > 3000 && Math.abs(s.volume - this.volume.level) >= 1) {
      this.volume = { level: Math.round(s.volume), muted: false };
      this.notifyExternalStateChange().catch(() => {});
    }
    if (m.media === this.media && m.state === "playing" && !this.heard) {
      this.heard = true;
      log(`playing ${Date.now() - this.asked} ms after the phone asked`);
    }
    if (!this.media || m.media !== this.media || m.state === was.state && m.media === was.media) return;
    if (m.state === "stopped") {
      this.media = "";
      if (m.reason === "ended") { log("ended: the next"); this.skip("next").catch(() => {}); }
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
setInterval(() => player.poll(), 500);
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
  logLevel: "info", // while it is new: what the phone sends is in the log
});
receiver.on("senderConnect", (s) => log(`connected: ${s.name}`));
receiver.on("senderDisconnect", (s) => log(`disconnected: ${s.name}`));
receiver.on("error", (e) => log("error", e));
await receiver.start();
await bridge("/dial", { port: DIAL_PORT, path: "/ytcr/ssdp/device-desc.xml", uuid });
log(`"${NAME}" is on the network to cast to`);
{
  const t0 = Date.now(), h = player.queue.requestHandler;
  h?.warm?.().then(() => log(`the session for the queue's neighbours made in ${Date.now() - t0} ms`), (e) => log("the session for the queue's neighbours:", e?.message ?? e));
}
const shutdown = async () => { try { await receiver.stop(); } catch { /* going anyway */ } process.exit(0); };
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
