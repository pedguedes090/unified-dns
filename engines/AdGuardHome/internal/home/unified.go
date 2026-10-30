package home

import "net/http"

// unifiedCapabilities describes the integration API, not resolver health.
const unifiedCapabilities = `{"contract_version":1,"engine":"adguard-home","capabilities":["doh","filtering","rewrites","clients","dns-settings"]}`

// Registered with httpReg so the existing control API authentication applies.
func handleUnifiedCapabilities(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte(unifiedCapabilities))
}
