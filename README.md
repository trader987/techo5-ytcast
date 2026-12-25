# techo5-ytcast

A [TECHO5](https://github.com/HuskerMinion/techo5) add-on that lets the phone's YouTube and YouTube Music apps
cast to a TECHO5 screen, as they cast to a TV.

- **YouTube** plays full screen on the device's video player (H.264 up to 720p, the original sound
  track, not YouTube's automatic dubs).
- **YouTube Music** plays as music, on the speaker, in the strip under the clock (title and artist).
  The device's previous and next move the phone's queue.
- Pause, resume, seek, volume and the progress bar work both ways.

The screen shows up in the apps' Cast list by itself (DIAL), with no pairing code.

## How it works

- `main.go` is the add-on: a bridge between the [TECHO5 add-on API](https://github.com/HuskerMinion/techo5/blob/main/docs/addon-api.md)
  and the receiver, which runs in Node from `runtime.tar.gz` (unpacked into the add-on's state on first start).
- `app/cast.mjs` is the receiver: [yt-cast-receiver](https://github.com/patrickkfkan/yt-cast-receiver)
  (`app/ytcr.cjs`, a patched bundle, see [THIRD-PARTY.md](THIRD-PARTY.md)) speaks YouTube's lounge
  protocol. A video's streams are looked up from YouTube's player API as the visionOS app asks for
  them (about 0.1 s on the device), with [yt-dlp](https://github.com/yt-dlp/yt-dlp) (`app/resolver.py`)
  only as a fallback.
- The device answers the phones' DIAL searches for the add-on (`dial.advertise`). UDP 1900 is TECHO5's own.

## Needs

An echod with the add-on API this uses: `media.play` with `audio_url`, `artist`, `start_ms` for audio,
`skip` and `stream`; `media.seek`; the `media.skip` event; `dial.advertise`. As of now these are on the
`topic/addon-media` branch of [trader987/techo5](https://github.com/trader987/techo5/tree/topic/addon-media) (with `topic/video-sheet` for the settings over a video), not yet in
TECHO5 itself. The add-on is built for 32-bit ARM (armv7), as the device's echod is, and needs about 150 MB
of storage, plus the room TECHO5 keeps free for updates.

## Building

```sh
# once: the runtime, Alpine 3.24's python3 and nodejs for armv7
apk.static --arch armv7 --root runtime/root --initdb --usermode --allow-untrusted \
  -X https://dl-cdn.alpinelinux.org/alpine/v3.24/main add python3 nodejs
curl -Lo runtime/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp

./build.sh http://<computer>:8766     # out/: the bridge, runtime.tar.gz, addon.json, entry.json
cd out && python3 -m http.server 8766
```

`go.mod` points the echod module at a checkout of that branch next to this one (`../techo5-yt/echod`);
change the `replace` line to where yours is. Then on the device's settings page, *Install your own add-on*
with `http://<computer>:8766/entry.json`. An update needs a higher `version` in `addon.json`.

## Limits

YouTube changes its lounge protocol and its player API from time to time; this breaks with it (December 2026
it began asking for a `screenIdSecret`). Live streams, Shorts' vertical videos and anything past 720p30 are
played as the device can.

## License

MIT for this repository's own code ([LICENSE](LICENSE)); the bundled receiver and its dependencies keep their
own licenses, LGPL-3.0 among them ([THIRD-PARTY.md](THIRD-PARTY.md)).
