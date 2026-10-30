package home

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestUnifiedCapabilities(t *testing.T) {
	w := httptest.NewRecorder()
	handleUnifiedCapabilities(w, httptest.NewRequest("GET", "/control/unified/capabilities", nil))
	var body struct {
		Version      int      `json:"contract_version"`
		Engine       string   `json:"engine"`
		Capabilities []string `json:"capabilities"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if w.Code != 200 || body.Version != 1 || body.Engine != "adguard-home" || len(body.Capabilities) != 6 {
		t.Fatalf("invalid contract: %s", w.Body.String())
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("must not cache admin response")
	}
}

func TestUnifiedFenceRejectsStaleAndPreviousBoot(t *testing.T) {
	f := &unifiedFence{}
	var writes atomic.Int32
	call := func(f *unifiedFence, path, epoch, boot string) int {
		r := httptest.NewRequest(http.MethodPost, path, nil)
		r.Header.Set("X-Unified-Epoch", epoch)
		r.Header.Set("X-Unified-Boot-Id", boot)
		w := httptest.NewRecorder()
		f.serve(w, r, func(w http.ResponseWriter, _ *http.Request) {
			if path == "/write" {
				writes.Add(1)
			}
			w.WriteHeader(200)
		})
		return w.Code
	}
	boot := f.boot()
	if call(f, "/write", "10", boot) != 409 {
		t.Fatal("unclaimed generation accepted")
	}
	if call(f, "/control/unified/fence/claim", "10", boot) != 200 || call(f, "/write", "10", boot) != 200 {
		t.Fatal("current generation rejected")
	}
	if call(f, "/control/unified/fence/claim", "11", boot) != 200 {
		t.Fatal("advance failed")
	}
	if call(f, "/write", "10", boot) != 409 || call(f, "/control/unified/fence/claim", "10", boot) != 409 {
		t.Fatal("stale generation accepted")
	}
	for _, bad := range []string{"", "0", "01", "-1", "+1", "1.0", " 11", "9007199254740992"} {
		if call(f, "/control/unified/fence/claim", bad, boot) != 400 {
			t.Fatalf("invalid epoch accepted: %q", bad)
		}
	}
	if call(&unifiedFence{}, "/write", "11", boot) != 409 {
		t.Fatal("old boot accepted after restart")
	}
	if writes.Load() != 1 {
		t.Fatal("unexpected mutations")
	}
}

func TestUnifiedFenceDrainsInflightMutation(t *testing.T) {
	f := &unifiedFence{}
	f.epoch.Store(10)
	started, release, oldDone, newDone := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan int, 1)
	request := func(path, epoch string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, path, nil)
		r.Header.Set("X-Unified-Epoch", epoch)
		r.Header.Set("X-Unified-Boot-Id", f.boot())
		return r
	}
	go func() {
		defer close(oldDone)
		f.serve(httptest.NewRecorder(), request("/write", "10"), func(http.ResponseWriter, *http.Request) { close(started); <-release })
	}()
	<-started
	go func() {
		w := httptest.NewRecorder()
		f.serve(w, request("/control/unified/fence/claim", "11"), func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })
		newDone <- w.Code
	}()
	select {
	case <-newDone:
		t.Fatal("fence acknowledged before old mutation drained")
	case <-time.After(20 * time.Millisecond):
	}
	close(release)
	<-oldDone
	if <-newDone != 200 || f.epoch.Load() != 11 {
		t.Fatal("advance failed after drain")
	}
	w := httptest.NewRecorder()
	f.serve(w, request("/write", "10"), func(http.ResponseWriter, *http.Request) { t.Error("late stale write executed") })
	if w.Code != 409 {
		t.Fatal("late request not fenced")
	}
}
