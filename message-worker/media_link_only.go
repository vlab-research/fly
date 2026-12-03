package messageworker

import (
	"context"

	"github.com/vlab-research/fly/message-worker/types"
)

// INTERIM: media for accounts whose provider cannot use our cached media
// handles goes by link. Every cached handle is a Meta media id, and
// planning/360dialog-integration.md assumes 360dialog cannot send one. This
// file is replaced by the provider-aware handle lookup of
// planning/provider-media.md §9 phase 4.

// AccountLookup reads a messaging account's provider. TokenStore satisfies it.
type AccountLookup interface {
	GetAccount(ctx context.Context, platform, platformAccountID string) (Account, error)
}

// WithAccounts lets media resolution see the sending account's provider.
// Without it every account is resolved as a Meta account.
func (w *Worker) WithAccounts(accounts AccountLookup) *Worker {
	w.accounts = accounts
	return w
}

// linkOnlyProvider reports whether a provider's media must go by link.
//
// Turn is not here on purpose: its sends refuse a Meta id loudly
// (ErrTurnMediaHandle) rather than falling back.
func linkOnlyProvider(p Provider) bool {
	return p == ProviderD360
}

// sendsMediaByLinkOnly reports whether cmd's account skips the handle lookup.
// A failed account lookup answers false: the send itself needs the same
// account and fails on it, so there is nothing to decide here.
func (w *Worker) sendsMediaByLinkOnly(ctx context.Context, cmd types.SendMessageCommand) bool {
	if w.accounts == nil {
		return false
	}
	account, err := w.accounts.GetAccount(ctx, string(cmd.Platform), cmd.PlatformAccountID)
	if err != nil {
		return false
	}
	return linkOnlyProvider(account.Provider)
}
