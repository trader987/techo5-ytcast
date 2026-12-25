# A yt-dlp kept running for the add-on: one video id a line on stdin, one JSON line back (the
# video's title, duration and HLS master), so Python, yt-dlp and its player cache are loaded once.
import json, sys
import yt_dlp
from yt_dlp.extractor.youtube.jsc._builtin import ejs

# YouTube's player, with the code its challenge is solved by already found in it, kept between videos:
# yt-dlp has this off by default. Kept under the player's own address, so a new player (YouTube puts one
# out every few days) is prepared again by itself.
ejs.EJSBaseJCP._ENABLE_PREPROCESSED_PLAYER_CACHE = True

# Node kept running for the challenge (jsc-server.cjs), the player's functions kept in it, instead of a
# new Node for every video that evaluates the whole prepared player again. yt-dlp's Node provider is
# changed here only in how it runs Node: what it sends and what it reads back are as yt-dlp has them.
import os, subprocess, tempfile, time
from yt_dlp.extractor.youtube.jsc._builtin import node as jsc_node

_server = None

def _construct_stdin(self, player, preprocessed, requests):
    global _server
    if _server is None or _server.poll() is not None:
        script = os.path.join(tempfile.gettempdir(), "jsc-lib-core.js")
        with open(script, "w") as f:
            f.write(self._lib_script.code + """
function require(name) { const result = (lib?.lib ?? lib)[name]; if (!result) { throw `Missing library: ${name}`; } return result; }
if (typeof structuredClone !== "function") { function structuredClone(x) { return JSON.parse(JSON.stringify(x)); } }
""" + self._core_script.code)
        here = os.path.dirname(os.path.abspath(__file__))
        _server = subprocess.Popen([self.runtime_info.path, os.path.join(here, "jsc-server.cjs"), script],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    reqs = [{"type": r.type.value, "challenges": r.input.challenges} for r in requests]
    data = ({"type": "preprocessed", "preprocessed_player": player, "requests": reqs} if preprocessed
            else {"type": "player", "player": player, "requests": reqs, "output_preprocessed": True})
    return json.dumps(data)

def _run_js_runtime(self, stdin):
    t = time.time()
    _server.stdin.write(stdin + "\n")
    _server.stdin.flush()
    line = _server.stdout.readline()
    if not line:
        raise jsc_node.JsChallengeProviderError("the challenge solver stopped")
    if os.environ.get("JSC_TIMES"):
        print(f"jsc {len(stdin) >> 10} KB in {time.time() - t:.2f} s", file=sys.stderr, flush=True)
    return line

jsc_node.NodeJCP._construct_stdin = _construct_stdin
jsc_node.NodeJCP._run_js_runtime = _run_js_runtime

def _ydl(**youtube):
    return yt_dlp.YoutubeDL({"quiet": True, "no_warnings": True, "noplaylist": True, "skip_download": True,
        "cachedir": os.path.join(os.environ.get("YTCAST_STATE", "."), "yt-cache"),
        # Not every language's machine translation of the captions: thousands of addresses built for nothing.
        "extractor_args": {"youtube": {"skip": ["translated_subs"], **youtube}},
        "js_runtimes": {"node": {"path": os.environ["NODE"]} if os.environ.get("NODE") else {}}})

# The HLS stream (what is played) comes from the visionOS client alone, and that client needs no
# JavaScript: asked alone, yt-dlp skips the TV client and its puzzle, which took most of the time
# (about 5 s a video on the device, against 1 to 2). The defaults stay for a video it says nothing for.
fast, full = _ydl(player_client=["visionos"]), _ydl()

def _resolve(ydl, vid):
    j = ydl.extract_info(f"https://www.youtube.com/watch?v={vid}", download=False, process=False)
    fmts = j.get("formats") or []
    murl = next((f["manifest_url"] for f in fmts if f.get("manifest_url")), None)
    # The sound alone, AAC in MP4, in the video's own language (for music played without its picture).
    m4a = sorted((f for f in fmts if str(f.get("format_id", "")).split("-")[0] == "140" and f.get("url")),
                 key=lambda f: -(f.get("language_preference") or 0))
    return {"id": vid, "title": j.get("title"), "duration": j.get("duration"), "manifest_url": murl,
            "artist": j.get("artist") or j.get("creator") or j.get("channel") or j.get("uploader"),
            "audio_url": m4a[0]["url"] if m4a else None}

for line in sys.stdin:
    vid = line.strip()
    try:
        out = _resolve(fast, vid)
        if not out["manifest_url"]:
            out = _resolve(full, vid)
    except Exception as e:
        try:
            out = _resolve(full, vid)
        except Exception as e:
            out = {"id": vid, "error": str(e)[:300]}
    print(json.dumps(out), flush=True)
