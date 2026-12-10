package server

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"git.aegis-hq.xyz/coldforge/cloistr-stash/internal/auth"
	"git.aegis-hq.xyz/coldforge/cloistr-stash/internal/config"
)

const stagingCookie = "cloistr_staging_auth_token"

// The whole path: environment, config.Load, New, then a request whose session
// is checked against a signer that records the Cookie header it was sent.
func TestSessionCookieName(t *testing.T) {
	for _, tc := range []struct {
		name    string
		setting string
		cookies string // Cookie header the browser sends
		forward string // Cookie header the signer must receive; "" = never asked
	}{
		{"empty setting reads auth_token", "", "auth_token=prod", "auth_token=prod"},
		{"empty setting ignores the staging name", "", stagingCookie + "=stg", ""},
		{"set: reads and forwards only that name", stagingCookie, "auth_token=prod; " + stagingCookie + "=stg", stagingCookie + "=stg"},
		{"set: no fallback to auth_token", stagingCookie, "auth_token=prod", ""},
		{"set: an empty cookie does not fall back", stagingCookie, stagingCookie + "=; auth_token=prod", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got []string
			signer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				got = append(got, r.Header.Get("Cookie"))
				_, _ = io.WriteString(w, `{"pubkey":"abc123"}`)
			}))
			defer signer.Close()

			t.Setenv("DRIVE_SIGNER_URL", signer.URL)
			t.Setenv("CLOISTR_AUTH_COOKIE_NAME", tc.setting)
			cfg, err := config.Load("/nonexistent/config.yml")
			if err != nil {
				t.Fatal(err)
			}
			s, err := New(cfg, nil, nil, auth.NewWhitelist(nil), nil, nil, nil, "", slog.New(slog.NewTextHandler(io.Discard, nil)))
			if err != nil {
				t.Fatal(err)
			}

			r := httptest.NewRequest(http.MethodGet, "/api/auth/status", nil)
			r.Header.Set("Cookie", tc.cookies)
			w := httptest.NewRecorder()
			s.Handler().ServeHTTP(w, r)
			var status auth.AuthResult
			if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil {
				t.Fatalf("status body %q: %v", w.Body.String(), err)
			}

			if status.Authenticated != (tc.forward != "") {
				t.Errorf("authenticated = %v, want %v", status.Authenticated, tc.forward != "")
			}
			if sent := strings.Join(got, " | "); sent != tc.forward {
				t.Errorf("signer received Cookie %q, want %q", sent, tc.forward)
			}

			// Server-side only: never in the page's config.
			w = httptest.NewRecorder()
			s.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/config.js", nil))
			if w.Code != http.StatusOK || strings.Contains(w.Body.String(), "auth_token") {
				t.Errorf("/config.js = %d, must be 200 without the cookie name: %s", w.Code, w.Body.String())
			}
		})
	}
}
