package home

import (
	"crypto/rand"
	"encoding/json"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
)

// unifiedCapabilities describes the integration API, not resolver health.
const unifiedCapabilities = `{"contract_version":1,"engine":"adguard-home","capabilities":["doh","filtering","rewrites","clients","dns-settings","fencing-v1"]}`

// Registered with httpReg so the existing control API authentication applies.
func handleUnifiedCapabilities(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(unifiedCapabilities))
}

// unifiedFence is shared by all listeners of one webAPI incarnation. It never
// runs on the DNS path. The gate is held until the control handler returns.
type unifiedFence struct {
	once   sync.Once
	bootID string
	epoch  atomic.Uint64
	gate   sync.Mutex
}

func (f *unifiedFence) boot() string {
	f.once.Do(func() { f.bootID = rand.Text() })
	return f.bootID
}

func (f *unifiedFence) serve(w http.ResponseWriter, r *http.Request, next http.HandlerFunc) {
	const epochHeader = "X-Unified-Epoch"
	const bootHeader = "X-Unified-Boot-Id"
	advance := r.URL.Path == "/control/unified/fence/claim" && r.Method == http.MethodPost
	tagged := len(r.Header.Values(epochHeader)) > 0 || len(r.Header.Values(bootHeader)) > 0
	if !tagged && !advance {
		if modifiesData(r.Method) {
			f.gate.Lock()
			defer f.gate.Unlock()
		}
		next(w, r)
		return
	}
	raw := r.Header.Get(epochHeader)
	epoch, err := strconv.ParseUint(raw, 10, 53)
	digits := raw != "" && raw[0] != '0'
	for _, c := range raw {
		if c < '0' || c > '9' {
			digits = false
		}
	}
	if err != nil || !digits || epoch == 0 || len(r.Header.Values(epochHeader)) != 1 || len(r.Header.Values(bootHeader)) != 1 {
		http.Error(w, "fence_headers", http.StatusBadRequest)
		return
	}
	if r.Header.Get(bootHeader) != f.boot() {
		http.Error(w, "fence_boot_changed", http.StatusConflict)
		return
	}
	f.gate.Lock()
	defer f.gate.Unlock()
	current := f.epoch.Load()
	if epoch < current || (!advance && epoch != current) {
		http.Error(w, "fence_stale", http.StatusConflict)
		return
	}
	if advance {
		f.epoch.Store(epoch)
	}
	next(w, r)
}

func (web *webAPI) handleUnifiedFence(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"fencing_version": 1, "bootId": web.unifiedFence.boot(), "epoch": web.unifiedFence.epoch.Load()})
}
