package executor

import (
	"testing"

	"github.com/vlab-research/exodus/types"
)

// The API reads a run as interrupted once no attempt has been saved for
// types.RunStaleAfter, so a live run must save well within that.
func TestRunStaleAfterLeavesRoomForSeveralSaves(t *testing.T) {
	if 4*attemptBatchInterval > types.RunStaleAfter {
		t.Fatalf("attemptBatchInterval %s is too close to types.RunStaleAfter %s: a running run could read as interrupted",
			attemptBatchInterval, types.RunStaleAfter)
	}
}
