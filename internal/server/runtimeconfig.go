package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"path"
	"regexp"
	"strings"
	"unicode"
)

// RuntimeConfig is the service configuration the web app reads at load time
// from /config.js, so one image can serve production and staging.
//
// It is the Go equivalent of the nginx template in collab-common's
// docs/runtime-config-adoption.md: the same CLOISTR_* variables, the same
// window.__CLOISTR_CONFIG__ global.
//
// FAIL CLOSED: there are no defaults. A variable that is unset is served as an
// empty string, and the page treats an empty value as missing configuration
// (an error), never as permission to use a production host. The deployment
// must set every key; the server logs the missing ones at startup.
type RuntimeConfig struct {
	RelayURL     string `json:"relayUrl"`
	BlossomURL   string `json:"blossomUrl"`
	DiscoveryURL string `json:"discoveryUrl"`
	SignerURL    string `json:"signerUrl"`
	AppURL       string `json:"appUrl"`
	Environment  string `json:"environment"`
	// EmbedParents is the space-separated list of exact origins allowed to
	// frame /embed/ pages and to receive their postMessage output. The server
	// sends it as the embed's CSP frame-ancestors; the embed checks its parent
	// against it. Empty means no site may frame the embed.
	EmbedParents string `json:"embedParents"`
	// BaseDomain is the domain the shared UI builds links to other services
	// from. Optional: on a cloistr.xyz or staging.cloistr.xyz host the UI takes
	// it from its own hostname; any other host must set it (@cloistr/ui 0.51+).
	BaseDomain string `json:"baseDomain,omitempty"`
}

// embedOrigin is the only shape an embed parent may take: https://host[:port],
// or http on localhost for development. Lower case, no trailing dot, no path,
// and none of ; , ' " * or whitespace, so a configured value can never add a
// directive or source to the frame-ancestors header it is written into.
var embedOrigin = regexp.MustCompile(
	`^(https://[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*` +
		`|http://(?:localhost|127\.0\.0\.1))(?::[0-9]{1,5})?$`)

// parseEmbedParents accepts exact origins separated by commas or whitespace
// and refuses the whole list if any entry is anything else, so a typo or an
// injection attempt stops the server at startup instead of being served.
func parseEmbedParents(raw string) (string, error) {
	var out []string
	for _, entry := range strings.FieldsFunc(raw, func(r rune) bool { return r == ',' || unicode.IsSpace(r) }) {
		if !embedOrigin.MatchString(entry) {
			return "", fmt.Errorf("CLOISTR_EMBED_PARENTS: %q is not an exact origin (https://host[:port])", entry)
		}
		out = append(out, entry)
	}
	return strings.Join(out, " "), nil
}

func runtimeConfigFromEnv(getenv func(string) string) (RuntimeConfig, error) {
	parents, err := parseEmbedParents(getenv("CLOISTR_EMBED_PARENTS"))
	if err != nil {
		return RuntimeConfig{}, err
	}
	return RuntimeConfig{
		RelayURL:     getenv("CLOISTR_RELAY_URL"),
		BlossomURL:   getenv("CLOISTR_BLOSSOM_URL"),
		DiscoveryURL: getenv("CLOISTR_DISCOVERY_URL"),
		SignerURL:    getenv("CLOISTR_SIGNER_URL"),
		AppURL:       getenv("CLOISTR_APP_URL"),
		Environment:  getenv("CLOISTR_ENVIRONMENT"),
		EmbedParents: parents,
		BaseDomain:   getenv("CLOISTR_BASE_DOMAIN"),
	}, nil
}

// handleConfigJS serves window.__CLOISTR_CONFIG__.
//
// no-store: a cached copy (browser or edge) would keep serving whichever
// environment it saw first. encoding/json escapes <, > and &, so a value
// cannot close the script element it is loaded into.
func (s *Server) handleConfigJS(w http.ResponseWriter, r *http.Request) {
	body, err := json.Marshal(s.runtimeConfig)
	if err != nil {
		http.Error(w, "config unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_, _ = w.Write([]byte("window.__CLOISTR_CONFIG__="))
	_, _ = w.Write(body)
	_, _ = w.Write([]byte(";\n"))
}

// setFrameHeaders decides who may frame a page. Only /embed/ pages may be
// framed, and only by the configured parents; every other page refuses.
func (s *Server) setFrameHeaders(w http.ResponseWriter, path string) {
	if isEmbedPath(path) && s.runtimeConfig.EmbedParents != "" {
		w.Header().Set("Content-Security-Policy", "frame-ancestors "+s.runtimeConfig.EmbedParents)
		return
	}
	w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
	w.Header().Set("X-Frame-Options", "DENY")
}

// isEmbedPath cleans first, so /embed/../ cannot carry the embed's framing
// permission onto the main app.
func isEmbedPath(p string) bool {
	p = path.Clean("/" + p)
	return p == "/embed" || strings.HasPrefix(p, "/embed/")
}

// missingRuntimeConfigKeys names, in a fixed order, every CLOISTR_* variable
// that left its value empty, so the server can say at startup what the page
// will be missing.
func missingRuntimeConfigKeys(c RuntimeConfig) []string {
	var missing []string
	for _, kv := range []struct{ key, value string }{
		{"CLOISTR_RELAY_URL", c.RelayURL},
		{"CLOISTR_BLOSSOM_URL", c.BlossomURL},
		{"CLOISTR_DISCOVERY_URL", c.DiscoveryURL},
		{"CLOISTR_SIGNER_URL", c.SignerURL},
		{"CLOISTR_APP_URL", c.AppURL},
		{"CLOISTR_ENVIRONMENT", c.Environment},
		{"CLOISTR_EMBED_PARENTS", c.EmbedParents},
	} {
		if kv.value == "" {
			missing = append(missing, kv.key)
		}
	}
	return missing
}
