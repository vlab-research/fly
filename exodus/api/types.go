package api

import (
	"time"

	"github.com/vlab-research/exodus/types"
)

// CreateBailRequest represents the payload for creating a new bail
type CreateBailRequest struct {
	Name        string               `json:"name"`
	Description string               `json:"description,omitempty"`
	Definition  types.BailDefinition `json:"definition"`
	Enabled     bool                 `json:"enabled"`
}

// UpdateBailRequest represents the payload for updating an existing bail
// All fields are optional to support partial updates
type UpdateBailRequest struct {
	Name        *string               `json:"name,omitempty"`
	Description *string               `json:"description,omitempty"`
	Definition  *types.BailDefinition `json:"definition,omitempty"`
	Enabled     *bool                 `json:"enabled,omitempty"`
}

// BailResponse wraps a bail with its most recent event and its most recent
// execution run. They differ when an error event was recorded after the run,
// as the executor does when a run stops on a save failure or panic.
type BailResponse struct {
	Bail      *types.Bail      `json:"bail"`
	LastEvent *types.BailEvent `json:"last_event,omitempty"`
	LastRun   *types.BailEvent `json:"last_run"`
}

// BailListItemResponse wraps a bail with a lightweight summary of its most
// recent event. Used by the list endpoint, which does not need the full audit
// fields present in BailResponse.LastEvent.
type BailListItemResponse struct {
	Bail      *types.Bail             `json:"bail"`
	LastEvent *types.BailEventSummary `json:"last_event,omitempty"`
	LastRun   *types.BailEventSummary `json:"last_run"`
}

// BailsListResponse contains a list of bails with their events
type BailsListResponse struct {
	Bails []*BailListItemResponse `json:"bails"`
}

// EventsListResponse contains a list of bail events
type EventsListResponse struct {
	Events []*types.BailEvent `json:"events"`
}

// AttemptResponse is one conversation a run tried to send to. Error is null on
// success. On runs that predate bail_attempts only the userid is known, so
// pageid and attempted_at are null.
type AttemptResponse struct {
	UserID      string     `json:"userid"`
	PageID      *string    `json:"pageid"`
	AttemptedAt *time.Time `json:"attempted_at"`
	Error       *string    `json:"error"`
}

// AttemptsListResponse is one page of a run's attempts
type AttemptsListResponse struct {
	Attempts []AttemptResponse `json:"attempts"`
}

// PreviewRequest represents the payload for previewing a bail definition
type PreviewRequest struct {
	Definition types.BailDefinition `json:"definition"`
}

// PreviewResponse contains the results of a bail preview
type PreviewResponse struct {
	Users  []UserPreview `json:"users"`
	Count  int           `json:"count"`
	SQL    string        `json:"sql"`
	Params []interface{} `json:"params"`
}

// UserPreview represents a user that matches bail conditions
type UserPreview struct {
	UserID string `json:"userid"`
	PageID string `json:"pageid"`
}

// ErrorResponse represents an error response
type ErrorResponse struct {
	Error   string `json:"error"`
	Message string `json:"message,omitempty"`
}
