package messageworker

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/vlab-research/fly/message-worker/mediaresolve"
	"github.com/vlab-research/fly/message-worker/types"
	"go.uber.org/zap"
)

// stubMediaStore is a MediaStore test double, following the same pattern as
// stub_clients.go: a small, explicitly-configured stand-in rather than a mock
// framework.
type stubMediaStore struct {
	handle *types.MediaHandle
	err    error

	calls        int
	lastAssetID  string
	lastAccount  string
	lastProvider Provider
}

func (s *stubMediaStore) GetHandle(ctx context.Context, assetID, accountID string, provider Provider) (*types.MediaHandle, error) {
	s.calls++
	s.lastAssetID = assetID
	s.lastAccount = accountID
	s.lastProvider = provider
	return s.handle, s.err
}

func (s *stubMediaStore) Close() {}

// capturingMessageSender records the platform payload it was asked to send,
// so tests can assert on its shape (by-id vs by-url) without a real client.
type capturingMessageSender struct {
	lastMessage interface{}
	calls       int
}

func (m *capturingMessageSender) SendMessage(ctx context.Context, platformAccountID, userID string, message interface{}, platformContext json.RawMessage) (*SendMessageResponse, error) {
	m.calls++
	m.lastMessage = message
	return &SendMessageResponse{MessageID: "msg_1", Success: true}, nil
}

func (m *capturingMessageSender) PassThreadControl(ctx context.Context, userID, platformAccountID, targetAppID, metadata string) error {
	return nil
}

const testAssetURL = "https://media.example.com/a/11111111-1111-1111-1111-111111111111"

func mediaCommand(platform types.PlatformType, url string) types.SendMessageCommand {
	return types.SendMessageCommand{
		CommandID:         "cmd_media_1",
		ConversationID:    "conv_1",
		UserID:            "user_1",
		Platform:          platform,
		PlatformAccountID: "account_1",
		Message: types.MessageContent{
			Type:      types.MessageTypeMedia,
			MediaType: mediaTypePtr(types.MediaTypeImage),
			MediaURL:  stringPtr(url),
		},
	}
}

// newMediaWorker is a worker whose accounts are all Meta. use=false gives Meta
// link-only modes.
func newMediaWorker(t *testing.T, sender MessageSender, store MediaStore, use bool) *Worker {
	t.Helper()
	providers := DefaultMediaProviders()
	if !use {
		providers[ProviderMeta] = mediaresolve.Modes{Link: true}
	}
	return newProviderMediaWorker(t, sender, store, NewStaticTokenStore("tok"), providers)
}

func newProviderMediaWorker(t *testing.T, sender MessageSender, store MediaStore, accounts TokenStore, providers MediaProviders) *Worker {
	t.Helper()
	mockBot := newMockBotserver()
	t.Cleanup(mockBot.Close)

	clients := map[types.PlatformType]MessageSender{
		types.PlatformMessenger: sender,
		types.PlatformWhatsApp:  sender,
	}
	w := NewWorker(clients, &mockEventProducer{}, mockBot.URL(), zap.NewNop())
	return w.WithMedia(store, accounts, providers, time.Hour)
}

// On a provider with the link mode a lookup failure is a miss and the message
// still sends, by URL.
func TestResolveMedia_StoreLookupError_DegradesToURL(t *testing.T) {
	store := &stubMediaStore{err: errors.New("crdb unavailable")}
	sender := &capturingMessageSender{}
	w := newMediaWorker(t, sender, store, true)

	cmd := mediaCommand(types.PlatformMessenger, testAssetURL)
	err := w.processSendMessage(context.Background(), cmd)
	if err != nil {
		t.Fatalf("expected no error to be surfaced to the caller, got %v", err)
	}
	if store.calls != 1 {
		t.Fatalf("expected store to be queried once, got %d calls", store.calls)
	}
	if sender.calls != 1 {
		t.Fatalf("expected message to still be sent, got %d calls", sender.calls)
	}
	msg, ok := sender.lastMessage.(types.MessengerSendRequest)
	if !ok {
		t.Fatalf("expected MessengerSendRequest, got %T", sender.lastMessage)
	}
	payload, ok := msg.Message.Attachment.Payload.(types.AttachmentPayload)
	if !ok {
		t.Fatalf("expected AttachmentPayload, got %T", msg.Message.Attachment.Payload)
	}
	if payload.URL != testAssetURL {
		t.Errorf("expected send by URL %q, got payload %+v", testAssetURL, payload)
	}
	if payload.AttachmentID != "" {
		t.Errorf("expected no attachment_id on a lookup failure, got %q", payload.AttachmentID)
	}
}

// A live, unexpired handle resolves by id on both Messenger and WhatsApp.
func TestResolveMedia_LiveHandle_SendsByID(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "platform_media_123"}}

	t.Run("messenger", func(t *testing.T) {
		sender := &capturingMessageSender{}
		w := newMediaWorker(t, sender, store, true)
		cmd := mediaCommand(types.PlatformMessenger, testAssetURL)
		if err := w.processSendMessage(context.Background(), cmd); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		msg := sender.lastMessage.(types.MessengerSendRequest)
		payload := msg.Message.Attachment.Payload.(types.AttachmentPayload)
		if payload.AttachmentID != "platform_media_123" {
			t.Errorf("expected attachment_id \"platform_media_123\", got payload %+v", payload)
		}
		if payload.URL != "" || payload.IsReusable != nil {
			t.Errorf("by-id payload must carry no url/is_reusable, got %+v", payload)
		}
	})

	t.Run("whatsapp", func(t *testing.T) {
		sender := &capturingMessageSender{}
		w := newMediaWorker(t, sender, store, true)
		cmd := mediaCommand(types.PlatformWhatsApp, testAssetURL)
		if err := w.processSendMessage(context.Background(), cmd); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		msg := sender.lastMessage.(types.WhatsAppMessage)
		if msg.Image == nil || msg.Image.ID != "platform_media_123" {
			t.Errorf("expected image.id \"platform_media_123\", got %+v", msg.Image)
		}
		if msg.Image.Link != "" {
			t.Errorf("by-id media must carry no link, got %+v", msg.Image)
		}
	})
}

// A document sent by cached media id still needs its name on the wire: the id
// carries none, and WhatsApp shows a nameless document as "untitled".
func TestResolveMedia_WhatsAppDocumentByID_KeepsFilename(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "platform_media_123"}}
	sender := &capturingMessageSender{}
	w := newMediaWorker(t, sender, store, true)

	cmd := mediaCommand(types.PlatformWhatsApp, testAssetURL+"/Informed%20Consent.docx")
	cmd.Message.MediaType = mediaTypePtr(types.MediaTypeFile)
	if err := w.processSendMessage(context.Background(), cmd); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	got, err := json.Marshal(sender.lastMessage)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	want := `{"type":"document","document":{"id":"platform_media_123","filename":"Informed Consent.docx"}}`
	if string(got) != want {
		t.Errorf("payload = %s, want %s", got, want)
	}
}

// No handle row (nil, nil) is an ordinary miss: send by URL on both platforms.
func TestResolveMedia_Miss_SendsByURL(t *testing.T) {
	store := &stubMediaStore{} // handle: nil, err: nil

	t.Run("messenger", func(t *testing.T) {
		sender := &capturingMessageSender{}
		w := newMediaWorker(t, sender, store, true)
		cmd := mediaCommand(types.PlatformMessenger, testAssetURL)
		if err := w.processSendMessage(context.Background(), cmd); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		msg := sender.lastMessage.(types.MessengerSendRequest)
		payload := msg.Message.Attachment.Payload.(types.AttachmentPayload)
		if payload.URL != testAssetURL {
			t.Errorf("expected send by URL, got payload %+v", payload)
		}
	})

	t.Run("whatsapp", func(t *testing.T) {
		sender := &capturingMessageSender{}
		w := newMediaWorker(t, sender, store, true)
		cmd := mediaCommand(types.PlatformWhatsApp, testAssetURL)
		if err := w.processSendMessage(context.Background(), cmd); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		msg := sender.lastMessage.(types.WhatsAppMessage)
		if msg.Image == nil || msg.Image.Link != testAssetURL {
			t.Errorf("expected send by URL, got %+v", msg.Image)
		}
	})
}

// A third-party URL never matches the /a/<uuid> shape, so it must never reach
// the store at all -- it is sent as-is, exactly as it is today.
func TestResolveMedia_ThirdPartyURL_NeverQueriesStore(t *testing.T) {
	const thirdPartyURL = "https://i.imgur.com/x.png"
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "should_not_be_used"}}
	sender := &capturingMessageSender{}
	w := newMediaWorker(t, sender, store, true)

	cmd := mediaCommand(types.PlatformMessenger, thirdPartyURL)
	if err := w.processSendMessage(context.Background(), cmd); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if store.calls != 0 {
		t.Fatalf("expected store not to be queried for a third-party URL, got %d calls", store.calls)
	}
	msg := sender.lastMessage.(types.MessengerSendRequest)
	payload := msg.Message.Attachment.Payload.(types.AttachmentPayload)
	if payload.URL != thirdPartyURL {
		t.Errorf("expected send by the original URL, got payload %+v", payload)
	}
}

// Rule 1 (§8.3): a legacy media_attachment_id command never touches the
// resolver or the store, and the payload is byte-for-byte unchanged.
func TestResolveMedia_LegacyAttachmentID_StoreNeverQueried(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "should_not_be_used"}}
	sender := &capturingMessageSender{}
	w := newMediaWorker(t, sender, store, true)

	cmd := types.SendMessageCommand{
		CommandID:         "cmd_legacy_1",
		ConversationID:    "conv_1",
		UserID:            "user_1",
		Platform:          types.PlatformMessenger,
		PlatformAccountID: "account_1",
		Message: types.MessageContent{
			Type:              types.MessageTypeMedia,
			MediaType:         mediaTypePtr(types.MediaTypeImage),
			MediaAttachmentID: stringPtr("1658615935222752"),
		},
	}
	if err := w.processSendMessage(context.Background(), cmd); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if store.calls != 0 {
		t.Fatalf("expected store not to be queried for a legacy attachment id, got %d calls", store.calls)
	}
	msg := sender.lastMessage.(types.MessengerSendRequest)
	payload := msg.Message.Attachment.Payload.(types.AttachmentPayload)
	if payload.AttachmentID != "1658615935222752" {
		t.Errorf("expected the legacy attachment_id unchanged, got payload %+v", payload)
	}
}

// A provider without the handle mode never queries the store.
func TestResolveMedia_HandleUseOff_StoreNeverQueried(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "should_not_be_used"}}
	sender := &capturingMessageSender{}
	w := newMediaWorker(t, sender, store, false)

	cmd := mediaCommand(types.PlatformMessenger, testAssetURL)
	if err := w.processSendMessage(context.Background(), cmd); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if store.calls != 0 {
		t.Fatalf("expected store not to be queried for a link-only provider, got %d calls", store.calls)
	}
	msg := sender.lastMessage.(types.MessengerSendRequest)
	payload := msg.Message.Attachment.Payload.(types.AttachmentPayload)
	if payload.URL != testAssetURL {
		t.Errorf("expected send by URL, got payload %+v", payload)
	}
}

// failingAccounts is a TokenStore whose lookup fails.
type failingAccounts struct{ *StaticTokenStore }

func (failingAccounts) GetAccount(ctx context.Context, platform, id string) (Account, error) {
	return Account{}, ErrTokenNotFound
}

func turnAccounts() TokenStore { return NewStaticTokenStore("turn-tok").WithProvider(ProviderTurn) }

// The handle is looked up for the account's own provider, so a number that
// moved provider never sends the old provider's ids.
func TestResolveMedia_LooksUpTheAccountsProvider(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "turn_media_1"}}
	sender := &capturingMessageSender{}
	w := newProviderMediaWorker(t, sender, store, turnAccounts(), DefaultMediaProviders())

	if err := w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, testAssetURL)); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if store.lastProvider != ProviderTurn || store.lastAccount != "account_1" {
		t.Fatalf("lookup = (%s, %s), want (account_1, turn)", store.lastAccount, store.lastProvider)
	}
	msg := sender.lastMessage.(types.WhatsAppMessage)
	if msg.Image == nil || msg.Image.ID != "turn_media_1" || msg.Image.Link != "" {
		t.Errorf("expected image by id turn_media_1, got %+v", msg.Image)
	}
}

// A miss on a handle-only provider is a plain error: reported as
// STATE_ACTIONS (conversation -> ERROR, dean retries), never sent.
func TestResolveMedia_HandleOnlyMiss_IsPlainErrorAndNotSent(t *testing.T) {
	expiring := time.Now().Add(30 * time.Minute)
	cases := map[string]*stubMediaStore{
		"no handle":       {},
		"dead handle":     {handle: &types.MediaHandle{PlatformMediaID: ""}},
		"expiring handle": {handle: &types.MediaHandle{PlatformMediaID: "x", ExpiresAt: &expiring}},
		"lookup failed":   {err: errors.New("crdb unavailable")},
	}
	for name, store := range cases {
		t.Run(name, func(t *testing.T) {
			sender := &capturingMessageSender{}
			mockBot := newMockBotserver()
			defer mockBot.Close()
			clients := map[types.PlatformType]MessageSender{types.PlatformWhatsApp: sender}
			w := NewWorker(clients, &mockEventProducer{}, mockBot.URL(), zap.NewNop()).
				WithMedia(store, turnAccounts(), DefaultMediaProviders(), time.Hour)

			err := w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, testAssetURL))
			var handled *HandledError
			if !errors.As(err, &handled) {
				t.Fatalf("expected a reported error, got %v", err)
			}
			var miss *mediaresolve.MissError
			if !errors.As(err, &miss) {
				t.Fatalf("expected a MissError, got %v", err)
			}
			if IsPlatformError(err) {
				t.Fatal("a miss must not be a PlatformError: FB-tagged errors strand the conversation in BLOCKED")
			}
			if sender.calls != 0 {
				t.Fatalf("nothing must be sent on a miss, got %d sends", sender.calls)
			}
			if len(mockBot.requests) != 1 || !strings.Contains(string(mockBot.requests[0]), `STATE_ACTIONS`) {
				t.Fatalf("expected one STATE_ACTIONS machine_report, got %q", mockBot.requests)
			}
		})
	}
}

// A third-party URL can never have a handle, so on a handle-only provider it
// fails without a lookup, and is reported under a tag dean does not retry:
// no retry could heal it.
func TestResolveMedia_HandleOnlyThirdPartyURL_FailsWithoutRetry(t *testing.T) {
	store := &stubMediaStore{}
	sender := &capturingMessageSender{}
	mockBot := newMockBotserver()
	defer mockBot.Close()
	clients := map[types.PlatformType]MessageSender{types.PlatformWhatsApp: sender}
	w := NewWorker(clients, &mockEventProducer{}, mockBot.URL(), zap.NewNop()).
		WithMedia(store, turnAccounts(), DefaultMediaProviders(), time.Hour)

	err := w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, "https://i.imgur.com/x.png"))
	var miss *mediaresolve.MissError
	if !errors.As(err, &miss) || miss.Reason != mediaresolve.MissNotLibraryURL || !miss.Permanent() {
		t.Fatalf("expected a permanent not_library_url miss, got %v", err)
	}
	if store.calls != 0 || sender.calls != 0 {
		t.Fatalf("expected no lookup and no send, got %d lookups %d sends", store.calls, sender.calls)
	}
	if len(mockBot.requests) != 1 {
		t.Fatalf("expected one machine_report, got %d", len(mockBot.requests))
	}
	var event SyntheticEvent
	if err := json.Unmarshal(mockBot.requests[0], &event); err != nil {
		t.Fatal(err)
	}
	var report MachineReportValue
	if err := json.Unmarshal(*event.Event.Value, &report); err != nil {
		t.Fatal(err)
	}
	if report.Error.Tag != MediaNotInLibraryTag || !strings.Contains(report.Error.Message, "media tab") {
		t.Fatalf("expected tag %s naming the fix, got %+v", MediaNotInLibraryTag, report.Error)
	}
}

// 360dialog is link-only by default: no lookup, sent by link, even with a
// handle in the store.
func TestResolveMedia_D360DefaultIsLink(t *testing.T) {
	store := &stubMediaStore{handle: &types.MediaHandle{PlatformMediaID: "should_not_be_used"}}
	sender := &capturingMessageSender{}
	accounts := NewStaticTokenStore("d360-key").WithProvider(ProviderD360)
	w := newProviderMediaWorker(t, sender, store, accounts, DefaultMediaProviders())

	if err := w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, testAssetURL)); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if store.calls != 0 {
		t.Fatalf("expected no lookup, got %d", store.calls)
	}
	msg := sender.lastMessage.(types.WhatsAppMessage)
	if msg.Image == nil || msg.Image.Link != testAssetURL {
		t.Errorf("expected image by link, got %+v", msg.Image)
	}
}

// The account lookup failing is a plain error, as the client's would be.
func TestResolveMedia_AccountLookupFails_IsPlainError(t *testing.T) {
	sender := &capturingMessageSender{}
	w := newProviderMediaWorker(t, sender, &stubMediaStore{}, failingAccounts{NewStaticTokenStore("")}, DefaultMediaProviders())

	err := w.processSendMessage(context.Background(), mediaCommand(types.PlatformWhatsApp, testAssetURL))
	if !errors.Is(err, ErrTokenNotFound) || IsPlatformError(err) {
		t.Fatalf("expected a plain token-not-found error, got %v", err)
	}
	if sender.calls != 0 {
		t.Fatalf("expected no send, got %d", sender.calls)
	}
}
