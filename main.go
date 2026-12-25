// techo5-ytcast: the device as a screen the YouTube and YouTube Music apps cast to.
//
// The cast protocol (DIAL and YouTube's Lounge) is yt-cast-receiver's (MIT), run in Node; yt-dlp finds
// each video's streams. Both come in runtime.tar.gz, an extra file, unpacked into the state folder. This
// program is the bridge between them and the device: it holds the add-on API's connection, starts the
// receiver, and serves it a few calls on loopback (play, seek, pause, volume, the device's state), so
// the receiver never sees the API's socket.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/HuskerMinion/techo5/echod/pkg/addonapi"
)

// dialPort is the TCP port the DIAL description and the apps are served on (addon.json's ports).
const dialPort = 8009

func main() {
	log.SetFlags(0)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	bin, state := os.Getenv("TECHO5_ADDON_BIN"), os.Getenv("TECHO5_ADDON_STATE")
	if bin == "" || state == "" {
		log.Fatal("ytcast: TECHO5_ADDON_BIN and TECHO5_ADDON_STATE are not set: run by the device")
	}
	rt, err := unpack(filepath.Join(bin, "runtime.tar.gz"), filepath.Join(state, "runtime"))
	if err != nil {
		log.Fatalf("ytcast: unpacking the runtime: %v", err)
	}
	c, err := addonapi.Dial(ctx, "")
	if err != nil {
		log.Fatalf("ytcast: %v", err)
	}
	b := &bridge{c: c, ctx: ctx}
	if st, err := c.DeviceStatus(ctx); err == nil {
		b.volume = st.Volume * 100 // the device says 0 to 1
	}
	go b.events()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	go http.Serve(ln, b.routes())
	go func() {
		<-c.Done()
		log.Printf("ytcast: the device hung up: %v", c.Err())
		stop()
	}()
	name := c.Welcome().Device.Name
	if name == "" {
		name = "TECHO5"
	}
	b.run(ctx, rt, state, ln.Addr().(*net.TCPAddr).Port, name)
}

// run keeps the receiver running until ctx ends, starting it again (after a pause that grows) when it
// stops.
func (b *bridge) run(ctx context.Context, rt, state string, port int, name string) {
	wait := time.Second
	for ctx.Err() == nil {
		began := time.Now()
		cmd := exec.CommandContext(ctx, filepath.Join(rt, "usr/bin/node"), filepath.Join(rt, "app/cast.mjs"))
		cmd.Dir = state // the receiver keeps its pairing with YouTube there (.node-persist)
		cmd.Env = append(os.Environ(),
			"LD_LIBRARY_PATH="+filepath.Join(rt, "usr/lib")+":"+filepath.Join(rt, "lib"),
			"ICU_DATA="+icuData(rt),
			"PYTHONPATH="+filepath.Join(rt, "app/yt-dlp"),
			"PYTHONHOME="+filepath.Join(rt, "usr"),
			"YTCAST_PYTHON="+filepath.Join(rt, "usr/bin/python3"),
			"NODE="+filepath.Join(rt, "usr/bin/node"),
			"YTCAST_BRIDGE="+fmt.Sprint(port),
			"YTCAST_DIAL_PORT="+fmt.Sprint(dialPort),
			"YTCAST_STATE="+state,
			"YTCAST_NAME="+name,
			"YTCAST_NO_SSDP=1",
			"TMPDIR="+filepath.Join(state, "tmp"),
		)
		_ = os.MkdirAll(filepath.Join(state, "tmp"), 0o700)
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
		cmd.WaitDelay = 5 * time.Second
		err := cmd.Run()
		if ctx.Err() != nil {
			return
		}
		log.Printf("ytcast: the receiver stopped: %v", err)
		b.withdraw()
		if time.Since(began) > time.Minute {
			wait = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		wait = min(wait*2, time.Minute)
	}
}

func icuData(rt string) string {
	m, _ := filepath.Glob(filepath.Join(rt, "usr/share/icu/*"))
	if len(m) > 0 {
		return m[0]
	}
	return ""
}

type bridge struct {
	c   *addonapi.Client
	ctx context.Context

	mu     sync.Mutex
	volume float64 // the device's, in percent
	vol    chan int
	skips  []addonapi.MediaSkip // next and previous pressed on the device, until /state hands them on
}

// events keeps the device's volume as it changes, and the skips pressed for the add-on's audio.
func (b *bridge) events() {
	for ev := range b.c.Events() {
		if ev.Event == addonapi.EventMediaSkip {
			var sk addonapi.MediaSkip
			if json.Unmarshal(ev.Data, &sk) == nil {
				b.mu.Lock()
				b.skips = append(b.skips, sk)
				b.mu.Unlock()
			}
			continue
		}
		if ev.Event != addonapi.EventDeviceState {
			continue
		}
		var st addonapi.DeviceState
		if json.Unmarshal(ev.Data, &st) == nil {
			b.mu.Lock()
			b.volume = st.Volume * 100 // the device says 0 to 1
			b.mu.Unlock()
		}
	}
}

// setVolume sets the device's volume, the latest only while one is on its way: the API takes a few a
// second, and a phone's volume key held down sends more.
func (b *bridge) setVolume(level int) {
	b.mu.Lock()
	if b.vol == nil {
		b.vol = make(chan int, 1)
		go func() {
			for l := range b.vol {
				if err := b.c.SetVolume(b.ctx, l); err != nil {
					log.Printf("ytcast: volume: %v", err)
				}
				time.Sleep(250 * time.Millisecond)
			}
		}()
	}
	b.volume = float64(level)
	b.mu.Unlock()
	select {
	case <-b.vol: // the one waiting is replaced
	default:
	}
	b.vol <- level
}

func (b *bridge) withdraw() {
	ctx, cancel := context.WithTimeout(b.ctx, 5*time.Second)
	defer cancel()
	_ = b.c.WithdrawDial(ctx)
}

func (b *bridge) routes() http.Handler {
	m := http.NewServeMux()
	call := func(path string, do func(ctx context.Context, body json.RawMessage) (any, error)) {
		m.HandleFunc("POST "+path, func(w http.ResponseWriter, r *http.Request) {
			var body json.RawMessage
			_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body)
			ctx, cancel := context.WithTimeout(b.ctx, 20*time.Second)
			defer cancel()
			v, err := do(ctx, body)
			w.Header().Set("Content-Type", "application/json")
			if err != nil {
				code := "error"
				var ae *addonapi.Error
				if errors.As(err, &ae) {
					code = ae.Code
				}
				w.WriteHeader(http.StatusBadGateway)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error(), "code": code})
				return
			}
			_ = json.NewEncoder(w).Encode(v)
		})
	}
	call("/play", func(ctx context.Context, body json.RawMessage) (any, error) {
		var p addonapi.MediaPlay
		if err := json.Unmarshal(body, &p); err != nil {
			return nil, err
		}
		if p.Kind == "" {
			p.Kind = addonapi.MediaVideo
		}
		var started addonapi.MediaStarted
		err := b.c.Call(ctx, addonapi.OpMediaPlay, p, &started)
		return started, err
	})
	call("/seek", func(ctx context.Context, body json.RawMessage) (any, error) {
		var s addonapi.MediaSeek
		if err := json.Unmarshal(body, &s); err != nil {
			return nil, err
		}
		return struct{}{}, b.c.SeekMedia(ctx, time.Duration(s.PositionMs)*time.Millisecond)
	})
	call("/pause", func(ctx context.Context, _ json.RawMessage) (any, error) { return struct{}{}, b.c.PauseMedia(ctx) })
	call("/resume", func(ctx context.Context, _ json.RawMessage) (any, error) { return struct{}{}, b.c.ResumeMedia(ctx) })
	call("/stop", func(ctx context.Context, _ json.RawMessage) (any, error) { return struct{}{}, b.c.StopMedia(ctx) })
	call("/volume", func(_ context.Context, body json.RawMessage) (any, error) {
		var v struct{ Level int }
		if err := json.Unmarshal(body, &v); err != nil {
			return nil, err
		}
		b.setVolume(min(max(v.Level, 0), 100))
		return struct{}{}, nil
	})
	call("/dial", func(ctx context.Context, body json.RawMessage) (any, error) {
		var d addonapi.DialAdvertise
		if err := json.Unmarshal(body, &d); err != nil {
			return nil, err
		}
		return struct{}{}, b.c.AdvertiseDial(ctx, d)
	})
	m.HandleFunc("GET /state", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(b.ctx, 5*time.Second)
		defer cancel()
		ms, err := b.c.MediaStatus(ctx)
		b.mu.Lock()
		vol, skips := b.volume, b.skips
		b.skips = nil
		b.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"media": ms, "volume": vol, "skips": skips})
	})
	return m
}
