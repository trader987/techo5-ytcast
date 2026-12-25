# Third-party code

## app/ytcr.cjs

A single-file bundle (esbuild, CommonJS, not minified: it is its own source) of
[yt-cast-receiver](https://github.com/patrickkfkan/yt-cast-receiver) 2.1.0 by Patrick Kan (MIT),
with the change of its pull request #12 (YouTube's lounge now asks for a `screenIdSecret`), and of
its dependencies. Changes made here are marked in the file with `ytcast:` or `techo5-ytcast:`:

- peer-dial: a stable UUID across restarts (`YTCAST_UUID`), and no SSDP of its own
  (`YTCAST_NO_SSDP`: TECHO5 answers searches for the add-on, `dial.advertise`);
- `DefaultPlaylistRequestHandler`: its youtubei.js session made at start (`warm`), without
  YouTube's player script, and kept when a phone leaves; `markWatched` not called;
- `Playlist`: the previous/next lookup runs behind the play (`__ytcastRefreshBehind`), and says
  when it is done (`ytcastRefreshed`);
- `DefaultPlaylistRequestHandler` exported from the bundle.

| Package | License |
|---|---|
| yt-cast-receiver 2.1.0 | MIT |
| youtubei.js 17.0.1 | MIT |
| @patrickkfkan/peer-dial 0.1.3, @patrickkfkan/peer-ssdp 0.1.0 | **LGPL-3.0** ([LICENSES/LGPL-3.0.txt](LICENSES/LGPL-3.0.txt), with [GPL-3.0](LICENSES/GPL-3.0.txt)) |
| @bufbuild/protobuf 2.2.2 | Apache-2.0 AND BSD-3-Clause ([LICENSES/Apache-2.0.txt](LICENSES/Apache-2.0.txt)) |
| ejs 3.1.10 | Apache-2.0 |
| sax 1.4.1 | ISC |
| meriyah, inherits, setprototypeof | ISC |
| qs | BSD-3-Clause |
| express 4 and its dependencies, xml2js, xmlbuilder, uuid, query-string, node-persist, line-by-line and the rest | MIT |

The LGPL-3.0 parts (peer-dial, peer-ssdp, and their changes above) stay under LGPL-3.0. They are
in the bundle in source form, and can be replaced: rebuild the bundle with another version of
them (`esbuild bundle-entry.mjs --bundle --platform=node --format=cjs`).

## app/xml/

`device-desc.xml` and `app-desc.xml` are peer-dial's DIAL templates (LGPL-3.0).

## The runtime (built, not in this repository)

`build.sh` packs Alpine Linux 3.24's python3 and nodejs for armv7 (each under its own license, as
Alpine ships them) and [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense) into `runtime.tar.gz`.
