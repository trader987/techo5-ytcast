// The JS challenge solver kept running for yt-dlp (resolver.py): yt-dlp's own solver scripts (ejs, lib
// and core) loaded once, and YouTube's player, once prepared, turned into its n and sig functions once
// per player and kept, so a video's challenge is only a call of them. One JSON request a line on stdin
// (what ejs's jsc.default takes), one JSON answer a line on stdout.
"use strict";
const fs = require("fs");
const crypto = require("crypto");
const readline = require("readline");
const vm = require("vm");

vm.runInThisContext(fs.readFileSync(process.argv[2], "utf8") + "\nglobalThis.jsc = jsc;");

const solvers = new Map(); // the prepared player's hash -> its {n, sig}
function solversFor(prepared) {
  const key = crypto.createHash("sha1").update(prepared).digest("hex");
  let s = solvers.get(key);
  if (!s) {
    s = { n: null, sig: null };
    Function("_result", prepared)(s);
    solvers.clear(); // one player at a time: a new one replaces it
    solvers.set(key, s);
  }
  return s;
}

function solve(data) {
  if (data.type === "player") {
    // Not prepared yet: ejs prepares it (the slow part, once per player), and its functions are kept.
    const out = globalThis.jsc.default({ ...data, output_preprocessed: true });
    if (out.preprocessed_player) solversFor(out.preprocessed_player);
    if (!data.output_preprocessed) delete out.preprocessed_player;
    return out;
  }
  const s = solversFor(data.preprocessed_player);
  return {
    type: "result",
    responses: data.requests.map((r) => {
      const f = s[r.type];
      if (!f) return { type: "error", error: `Failed to extract ${r.type} function` };
      try {
        return { type: "result", data: Object.fromEntries(r.challenges.map((c) => [c, f(c)])) };
      } catch (e) {
        return { type: "error", error: e instanceof Error ? `${e.message}\n${e.stack}` : `${e}` };
      }
    }),
  };
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  let out;
  try {
    out = solve(JSON.parse(line));
  } catch (e) {
    out = { type: "error", error: e instanceof Error ? e.message : `${e}` };
  }
  process.stdout.write(JSON.stringify(out) + "\n");
});
