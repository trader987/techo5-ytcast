#!/usr/bin/env python3
# Writes out/entry.json: the add-on's own entry, its files pinned, served from BASE (the laptop, over
# plain http on the home network, which an own add-on may use).
import hashlib, json, os, sys
base = sys.argv[1].rstrip("/")
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")
def pin(name):
    b = open(os.path.join(out, name), "rb").read()
    return {"url": f"{base}/{name}", "sha256": hashlib.sha256(b).hexdigest(), "size": len(b)}
man = json.load(open(os.path.join(out, "addon.json")))
entry = {
    "id": man["id"], "name": "YouTube cast", "author": "trader987",
    "summary": "Cast from the YouTube and YouTube Music apps to this screen.",
    "repo": "https://github.com/trader987/techo5-ytcast",
    "versions": [{
        "version": man["version"],
        "min_techo5": {"show": "v1.6.73"},
        "requires": ["api1", "files", "volume1", "device1", "dial1"],
        "api": 1, "capabilities": man["capabilities"],
        "binaries": {"arm": pin("techo5-ytcast-arm")},
        "files": {"arm": [dict(name="runtime.tar.gz", **pin("runtime.tar.gz"))]},
        "manifest": pin("addon.json"),
        "ports": man["ports"], "root": False,
        "memory_mb": man["memory_mb"], "disk_mb": 150,
    }],
}
json.dump(entry, open(os.path.join(out, "entry.json"), "w"), indent=2)
print(json.dumps(entry, indent=2)[:400])
