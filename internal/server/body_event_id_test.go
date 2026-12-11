package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/nbd-wtf/go-nostr"

	"git.aegis-hq.xyz/coldforge/cloistr-stash/internal/metadata"
)

// The routes that take a signed event in the body refuse one whose id is not
// the event's hash with 400, before the relay sees it.
func TestBodyEventIDMustMatchTheEvent(t *testing.T) {
	sk := nostr.GeneratePrivateKey()
	routes := []struct {
		name   string
		kind   int
		tags   nostr.Tags
		call   func(s *Server, w http.ResponseWriter, r *http.Request)
		method string
		path   string
	}{
		{"file metadata", metadata.KindFileMetadata, nostr.Tags{{"d", "file-1"}}, (*Server).handlePublishMetadata, http.MethodPost, "/api/metadata"},
		{"folder create", metadata.KindFolderMetadata, nostr.Tags{{"d", "f-1"}}, (*Server).handleCreateFolder, http.MethodPost, "/api/folders"},
		{"folder delete", 5, nostr.Tags{{"a", "30079:x:f-1"}}, (*Server).handleDeleteFolder, http.MethodDelete, "/api/folders/f-1"},
		{"share", metadata.KindFileShare, nostr.Tags{{"d", "share-1"}, {"p", strings.Repeat("c", 64)}}, (*Server).handleCreateShare, http.MethodPost, "/api/shares"},
	}
	for _, rt := range routes {
		t.Run(rt.name, func(t *testing.T) {
			s := setupTestServer(t)
			s.metadata = storeFor(t, newRelayStub(t, "accept").URL, true)
			ev := nostr.Event{Kind: rt.kind, CreatedAt: nostr.Now(), Tags: rt.tags, Content: "x"}
			if err := ev.Sign(sk); err != nil {
				t.Fatal(err)
			}
			send := func(e nostr.Event) int {
				body, _ := json.Marshal(e)
				r := httptest.NewRequest(rt.method, rt.path, bytes.NewReader(body))
				r.SetPathValue("id", "f-1")
				w := httptest.NewRecorder()
				rt.call(s, w, r)
				return w.Code
			}
			for _, id := range []string{strings.Repeat("0", 64), strings.ToUpper(ev.ID), ""} {
				changed := ev
				changed.ID = id
				if code := send(changed); code != http.StatusBadRequest {
					t.Errorf("id %q: status %d, want 400", id, code)
				}
			}
			if code := send(ev); code >= 300 {
				t.Errorf("the unchanged event: status %d, want success", code)
			}
		})
	}
}
