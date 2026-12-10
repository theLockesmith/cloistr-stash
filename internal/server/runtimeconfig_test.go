package server

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"git.aegis-hq.xyz/coldforge/cloistr-stash/internal/config"
)

func envFrom(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

// Fail closed: an unset key is served empty, never as a production host, so a
// staging deployment that forgets one cannot silently talk to production.
func TestRuntimeConfigHasNoProductionFallback(t *testing.T) {
	got := mustRuntimeConfig(t, envFrom(nil))
	if got != (RuntimeConfig{}) {
		t.Fatalf("with no environment every value must be empty, got %+v", got)
	}
}

func TestConfigJSWithNoEnvironmentNamesNoProductionHost(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(nil))
	_, w := configJS(t, s)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	if body := w.Body.String(); strings.Contains(body, "cloistr.xyz") || strings.Contains(body, "production") {
		t.Fatalf("/config.js names production with no environment set: %q", body)
	}
}

func TestMissingRuntimeConfigKeys(t *testing.T) {
	all := []string{
		"CLOISTR_RELAY_URL", "CLOISTR_BLOSSOM_URL", "CLOISTR_DISCOVERY_URL", "CLOISTR_SIGNER_URL",
		"CLOISTR_APP_URL", "CLOISTR_ENVIRONMENT", "CLOISTR_EMBED_PARENTS",
	}
	if got := missingRuntimeConfigKeys(RuntimeConfig{}); strings.Join(got, ",") != strings.Join(all, ",") {
		t.Errorf("empty config: missing = %v, want %v", got, all)
	}
	full := mustRuntimeConfig(t, envFrom(map[string]string{
		"CLOISTR_RELAY_URL": "wss://r", "CLOISTR_BLOSSOM_URL": "https://b", "CLOISTR_DISCOVERY_URL": "https://d",
		"CLOISTR_SIGNER_URL": "https://s", "CLOISTR_APP_URL": "https://a", "CLOISTR_ENVIRONMENT": "staging",
		"CLOISTR_EMBED_PARENTS": "https://p.example",
	}))
	if got := missingRuntimeConfigKeys(full); len(got) != 0 {
		t.Errorf("full config: missing = %v, want none", got)
	}
}

func TestRuntimeConfigEnvOverrides(t *testing.T) {
	got := mustRuntimeConfig(t, envFrom(map[string]string{
		"CLOISTR_RELAY_URL":     "wss://relay.staging.cloistr.xyz",
		"CLOISTR_BLOSSOM_URL":   "https://blossom.staging.cloistr.xyz",
		"CLOISTR_DISCOVERY_URL": "https://discover.staging.cloistr.xyz",
		"CLOISTR_SIGNER_URL":    "https://signer.staging.cloistr.xyz",
		"CLOISTR_APP_URL":       "https://stash.staging.cloistr.xyz",
		"CLOISTR_ENVIRONMENT":   "staging",
		"CLOISTR_EMBED_PARENTS": "https://space.staging.cloistr.xyz",
	}))
	want := RuntimeConfig{
		RelayURL:     "wss://relay.staging.cloistr.xyz",
		BlossomURL:   "https://blossom.staging.cloistr.xyz",
		DiscoveryURL: "https://discover.staging.cloistr.xyz",
		SignerURL:    "https://signer.staging.cloistr.xyz",
		AppURL:       "https://stash.staging.cloistr.xyz",
		Environment:  "staging",
		EmbedParents: "https://space.staging.cloistr.xyz",
	}
	if got != want {
		t.Fatalf("overrides:\n got %+v\nwant %+v", got, want)
	}
}

// configJS fetches /config.js and returns the decoded object plus the response.
func configJS(t *testing.T, s *Server) (map[string]string, *httptest.ResponseRecorder) {
	t.Helper()
	w := httptest.NewRecorder()
	s.mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/config.js", nil))
	body := strings.TrimSpace(w.Body.String())
	const prefix = "window.__CLOISTR_CONFIG__="
	if !strings.HasPrefix(body, prefix) || !strings.HasSuffix(body, ";") {
		t.Fatalf("unexpected body: %q", body)
	}
	var got map[string]string
	if err := json.Unmarshal([]byte(strings.TrimSuffix(strings.TrimPrefix(body, prefix), ";")), &got); err != nil {
		t.Fatalf("body is not a JSON assignment: %v (%q)", err, body)
	}
	return got, w
}

func TestConfigJSServesRuntimeConfig(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(map[string]string{
		"CLOISTR_RELAY_URL":   "wss://relay.staging.cloistr.xyz",
		"CLOISTR_ENVIRONMENT": "staging",
	}))

	got, w := configJS(t, s)
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/javascript") {
		t.Errorf("Content-Type = %q", ct)
	}
	// A cached copy would keep serving whichever environment a browser saw first.
	if cc := w.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	want := map[string]string{
		"relayUrl":     "wss://relay.staging.cloistr.xyz",
		"blossomUrl":   "",
		"discoveryUrl": "",
		"signerUrl":    "",
		"appUrl":       "",
		"environment":  "staging",
		"embedParents": "",
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}

func TestConfigJSEscapesScriptBreakout(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(map[string]string{
		"CLOISTR_ENVIRONMENT": `</script><script>alert(1)</script>`,
	}))
	got, w := configJS(t, s)
	if strings.Contains(w.Body.String(), "</script>") {
		t.Fatalf("raw markup in body: %q", w.Body.String())
	}
	if got["environment"] != `</script><script>alert(1)</script>` {
		t.Fatalf("value not round-tripped: %q", got["environment"])
	}
}

func TestConfigJSWinsOverStaticFile(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.js"), []byte("STALE"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := setupTestServer(t)
	s.webDir = dir
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(map[string]string{"CLOISTR_ENVIRONMENT": "production"}))

	got, _ := configJS(t, s)
	if got["environment"] != "production" {
		t.Fatalf("got %v", got)
	}
}

func mustRuntimeConfig(t *testing.T, getenv func(string) string) RuntimeConfig {
	t.Helper()
	c, err := runtimeConfigFromEnv(getenv)
	if err != nil {
		t.Fatalf("runtimeConfigFromEnv: %v", err)
	}
	return c
}

func TestParseEmbedParentsAcceptsExactOrigins(t *testing.T) {
	cases := map[string]string{
		"https://space.cloistr.xyz":                                    "https://space.cloistr.xyz",
		"https://space.cloistr.xyz, https://space.staging.cloistr.xyz": "https://space.cloistr.xyz https://space.staging.cloistr.xyz",
		"https://space.cloistr.xyz\thttps://a.example:8443":            "https://space.cloistr.xyz https://a.example:8443",
		"http://localhost:5173":                                        "http://localhost:5173",
		"http://127.0.0.1":                                             "http://127.0.0.1",
		"":                                                             "",
	}
	for in, want := range cases {
		got, err := parseEmbedParents(in)
		if err != nil || got != want {
			t.Errorf("parseEmbedParents(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
}

func TestParseEmbedParentsRefusesAnythingElse(t *testing.T) {
	for _, in := range []string{
		"https://space.cloistr.xyz;script-src", // would add a CSP directive
		"https://space.cloistr.xyz; script-src 'unsafe-inline'",
		"https://space.cloistr.xyz;",
		"https://space.cloistr.xyz'",
		`https://space.cloistr.xyz"`,
		"'none'",
		"'self'",
		"*",
		"https://*.cloistr.xyz",
		"https:",
		"http://space.cloistr.xyz", // plain http off localhost
		"https://space.cloistr.xyz/",
		"https://space.cloistr.xyz/files",
		"https://space.cloistr.xyz?x=1",
		"https://space.cloistr.xyz#x",
		"https://user@space.cloistr.xyz",
		"https://Space.cloistr.xyz",
		"https://space.cloistr.xyz.", // browsers drop the dot, so it never matches
		"https://space..cloistr.xyz",
		"https://-space.cloistr.xyz",
		"https://space.cloistr.xyz:",
		"https://space.cloistr.xyz:123456",
		"space.cloistr.xyz",
		"javascript:alert(1)",
		"data:",
		"https://space.cloistr.xyz https://evil.example/", // one bad entry refuses the list
	} {
		if got, err := parseEmbedParents(in); err == nil {
			t.Errorf("parseEmbedParents(%q) = %q, want an error", in, got)
		}
	}
}

func TestServerRefusesToStartOnABadEmbedParent(t *testing.T) {
	t.Setenv("CLOISTR_EMBED_PARENTS", "https://space.cloistr.xyz;script-src")
	if _, err := runtimeConfigFromEnv(os.Getenv); err == nil {
		t.Fatal("runtimeConfigFromEnv accepted an injected directive")
	}
	if s, err := New(&config.Config{}, nil, nil, nil, nil, nil, nil, t.TempDir(), slog.Default()); err == nil || s != nil {
		t.Fatalf("New = %v, %v; want nil and an error", s, err)
	}
}

func staticHeaders(t *testing.T, s *Server, path string) http.Header {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html></html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	s.webDir = dir
	w := httptest.NewRecorder()
	s.handleStatic(w, httptest.NewRequest(http.MethodGet, path, nil))
	return w.Header()
}

func TestOnlyEmbedPagesMayBeFramed(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(map[string]string{"CLOISTR_EMBED_PARENTS": "https://space.cloistr.xyz"}))

	h := staticHeaders(t, s, "/embed/files")
	if got := h.Get("Content-Security-Policy"); got != "frame-ancestors https://space.cloistr.xyz" {
		t.Errorf("embed CSP = %q", got)
	}
	if got := h.Get("X-Frame-Options"); got != "" {
		t.Errorf("embed X-Frame-Options = %q, want none (it would override frame-ancestors in old browsers)", got)
	}

	for _, p := range []string{"/", "/index.html", "/files", "/embedded", "/embed/../index.html"} {
		h := staticHeaders(t, s, p)
		if got := h.Get("Content-Security-Policy"); got != "frame-ancestors 'none'" {
			t.Errorf("%s CSP = %q", p, got)
		}
		if got := h.Get("X-Frame-Options"); got != "DENY" {
			t.Errorf("%s X-Frame-Options = %q", p, got)
		}
	}
}

func TestEmbedRefusesFramingWithAnEmptyParentList(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(map[string]string{"CLOISTR_EMBED_PARENTS": ","}))
	h := staticHeaders(t, s, "/embed/files")
	if got := h.Get("Content-Security-Policy"); got != "frame-ancestors 'none'" {
		t.Errorf("CSP = %q, want 'none'", got)
	}
}

// No embed parent configured means nobody may frame the embed; it never falls
// back to production Space.
func TestEmbedRefusesFramingWithNoParentConfigured(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(nil))
	h := staticHeaders(t, s, "/embed/files")
	if got := h.Get("Content-Security-Policy"); got != "frame-ancestors 'none'" {
		t.Errorf("CSP = %q, want 'none'", got)
	}
}

// @cloistr/ui 0.51 needs baseDomain on any host that is not a Cloistr one (CI,
// self-hosted). Unset, the key is left out: a Cloistr host derives it itself.
func TestConfigJSBaseDomain(t *testing.T) {
	s := setupTestServer(t)
	s.runtimeConfig = mustRuntimeConfig(t, envFrom(map[string]string{"CLOISTR_BASE_DOMAIN": "smoke.invalid"}))
	if got, _ := configJS(t, s); got["baseDomain"] != "smoke.invalid" {
		t.Errorf("baseDomain = %q, want smoke.invalid", got["baseDomain"])
	}

	s.runtimeConfig = mustRuntimeConfig(t, envFrom(nil))
	if got, w := configJS(t, s); strings.Contains(w.Body.String(), "baseDomain") {
		t.Errorf("unset base domain served: %v", got)
	}
}
