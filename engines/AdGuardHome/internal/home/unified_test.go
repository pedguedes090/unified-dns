package home

import (
	"encoding/json"
	"net/http/httptest"
	"testing"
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
	if w.Code != 200 || body.Version != 1 || body.Engine != "adguard-home" || len(body.Capabilities) != 5 {
		t.Fatalf("invalid contract: %s", w.Body.String())
	}
	if w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("must not cache admin response")
	}
}
