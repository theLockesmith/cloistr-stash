package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"git.aegis-hq.xyz/coldforge/cloistr-common/buildinfo"
)

// /version.json names the commit this binary was built from, so a rollout can
// be proven by comparing it with the pipeline's commit.
func TestVersionJSONNamesTheBuild(t *testing.T) {
	const sha = "0123456789abcdef0123456789abcdef01234567"
	old := [4]string{buildinfo.Commit, buildinfo.Ref, buildinfo.Pipeline, buildinfo.BuiltAt}
	buildinfo.Commit, buildinfo.Ref, buildinfo.Pipeline, buildinfo.BuiltAt = sha, "master", "4242", "2026-12-02T00:00:00.000Z"
	t.Cleanup(func() {
		buildinfo.Commit, buildinfo.Ref, buildinfo.Pipeline, buildinfo.BuiltAt = old[0], old[1], old[2], old[3]
	})

	// A stale static file of the same name must not win over the live answer.
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "version.json"), []byte(`{"commit":"STALE"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html>spa</html>"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := setupTestServer(t)
	s.webDir = dir

	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/version.json", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("status %d, body %q", w.Code, w.Body.String())
	}
	if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Errorf("Content-Type = %q", ct)
	}
	if cc := w.Header().Get("Cache-Control"); !strings.Contains(cc, "no-store") {
		t.Errorf("Cache-Control = %q, want no-store", cc)
	}
	var got map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("not JSON: %v: %q", err, w.Body.String())
	}
	want := map[string]string{"commit": sha, "ref": "master", "pipeline": "4242", "builtAt": "2026-12-02T00:00:00.000Z"}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%s = %q, want %q", k, got[k], v)
		}
	}
}
