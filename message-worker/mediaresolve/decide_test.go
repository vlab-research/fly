package mediaresolve

import (
	"errors"
	"testing"
	"time"

	"github.com/vlab-research/fly/message-worker/types"
)

func TestDecide(t *testing.T) {
	now := at("2026-08-09T12:00:00Z")
	const margin = time.Hour
	live := &types.MediaHandle{PlatformMediaID: "abc"}
	dead := &types.MediaHandle{}
	expiring := &types.MediaHandle{PlatformMediaID: "abc", ExpiresAt: ptr(at("2026-08-09T12:30:00Z"))}

	both := Modes{Handle: true, Link: true}
	handleOnly := Modes{Handle: true}
	linkOnly := Modes{Link: true}

	tests := []struct {
		name       string
		modes      Modes
		lookup     Lookup
		wantKind   types.MediaSendKind
		wantReason MissReason
		wantMiss   bool
	}{
		{"both, live handle", both, Lookup{LibraryURL: true, Handle: live}, types.MediaByID, "", false},
		{"both, no handle", both, Lookup{LibraryURL: true}, types.MediaByURL, MissNoHandle, false},
		{"both, lookup error", both, Lookup{LibraryURL: true, Err: errors.New("db")}, types.MediaByURL, MissLookupFailed, false},
		{"both, third-party url", both, Lookup{}, types.MediaByURL, MissNotLibraryURL, false},
		{"handle only, live handle", handleOnly, Lookup{LibraryURL: true, Handle: live}, types.MediaByID, "", false},
		{"handle only, no handle", handleOnly, Lookup{LibraryURL: true}, 0, MissNoHandle, true},
		{"handle only, dead handle", handleOnly, Lookup{LibraryURL: true, Handle: dead}, 0, MissHandleDead, true},
		{"handle only, expiring handle", handleOnly, Lookup{LibraryURL: true, Handle: expiring}, 0, MissHandleExpiring, true},
		{"handle only, lookup error", handleOnly, Lookup{LibraryURL: true, Err: errors.New("db")}, 0, MissLookupFailed, true},
		{"handle only, third-party url", handleOnly, Lookup{}, 0, MissNotLibraryURL, true},
		// A link-only provider ignores any handle it is handed.
		{"link only, live handle", linkOnly, Lookup{LibraryURL: true, Handle: live}, types.MediaByURL, "", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, reason, err := Decide(now, assetURL, tt.modes, tt.lookup, margin)
			if reason != tt.wantReason {
				t.Errorf("reason = %q, want %q", reason, tt.wantReason)
			}
			if tt.wantMiss {
				var miss *MissError
				if !errors.As(err, &miss) || miss.Reason != tt.wantReason {
					t.Fatalf("want MissError(%s), got %v", tt.wantReason, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error %v", err)
			}
			if got.Kind != tt.wantKind {
				t.Errorf("kind = %v, want %v", got.Kind, tt.wantKind)
			}
			if got.Kind == types.MediaByURL && got.URL != assetURL {
				t.Errorf("url = %q", got.URL)
			}
		})
	}
}

func TestMissError_OnlyAThirdPartyURLIsPermanent(t *testing.T) {
	for _, r := range []MissReason{MissLookupFailed, MissNoHandle, MissHandleDead, MissHandleExpiring} {
		if (&MissError{Reason: r}).Permanent() {
			t.Errorf("%s must be retried: the reconciler can heal it", r)
		}
	}
	if !(&MissError{Reason: MissNotLibraryURL}).Permanent() {
		t.Error("not_library_url can never heal")
	}
}
