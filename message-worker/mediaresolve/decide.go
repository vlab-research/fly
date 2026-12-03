package mediaresolve

import (
	"fmt"
	"time"

	"github.com/vlab-research/fly/message-worker/types"
)

// Modes are the ways one provider may address media: by a handle (a media id
// that provider issued) and/or by link (the asset's public URL).
type Modes struct {
	Handle bool
	Link   bool
}

// MissReason says why no usable handle was found.
type MissReason string

const (
	MissNotLibraryURL  MissReason = "not_library_url"
	MissLookupFailed   MissReason = "lookup_failed"
	MissNoHandle       MissReason = "no_handle"
	MissHandleDead     MissReason = "handle_dead"
	MissHandleExpiring MissReason = "handle_expiring"
)

// MissError is a miss on a provider that cannot send by link. It is a plain
// error on purpose: the conversation goes to ERROR, and for a miss the
// reconciler can heal, dean retries it. A platform error code here would
// strand the conversation in BLOCKED.
type MissError struct {
	Reason MissReason
}

func (e *MissError) Error() string {
	if e.Permanent() {
		return "media URL is not from the media library, and this number's provider sends media only by an id it issued: upload the file in the media tab and use its URL"
	}
	return fmt.Sprintf("no usable media handle for this provider (%s) and the provider does not send media by link", e.Reason)
}

// Permanent reports a miss no retry can heal: a third-party URL never gets a
// handle, so retrying it only spends the participant's retry budget.
func (e *MissError) Permanent() bool {
	return e.Reason == MissNotLibraryURL
}

// Lookup is what the shell found for one asset on one account and provider.
// LibraryURL is false for a URL that is not one of our /a/<uuid> assets, in
// which case no lookup was made.
type Lookup struct {
	LibraryURL bool
	Handle     *types.MediaHandle
	Err        error
}

// Decide chooses how to address one media message under a provider's modes.
// It returns a by-id or by-link sendable, or a *MissError when the provider
// has no link mode and no usable handle exists.
func Decide(now time.Time, url string, modes Modes, lookup Lookup, margin time.Duration) (types.MediaSendable, MissReason, error) {
	byURL := types.MediaSendable{Kind: types.MediaByURL, URL: url}

	reason := missReason(now, lookup, margin)
	if modes.Handle && reason == "" {
		return Resolve(now, url, lookup.Handle, margin), "", nil
	}
	if !modes.Handle {
		return byURL, "", nil
	}
	if modes.Link {
		return byURL, reason, nil
	}
	return types.MediaSendable{}, reason, &MissError{Reason: reason}
}

// missReason is "" when the lookup produced a usable handle.
func missReason(now time.Time, lookup Lookup, margin time.Duration) MissReason {
	switch {
	case !lookup.LibraryURL:
		return MissNotLibraryURL
	case lookup.Err != nil:
		return MissLookupFailed
	case lookup.Handle == nil:
		return MissNoHandle
	case lookup.Handle.PlatformMediaID == "":
		return MissHandleDead
	}
	if !usable(now, lookup.Handle, margin) {
		return MissHandleExpiring
	}
	return ""
}
