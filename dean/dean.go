package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/caarlos0/env/v6"
	"github.com/jackc/pgx/v4/pgxpool"
	"github.com/vlab-research/fly/logging"
)

func merge(cs ...<-chan *ExternalEvent) <-chan *ExternalEvent {
	var wg sync.WaitGroup
	out := make(chan *ExternalEvent)
	output := func(c <-chan *ExternalEvent) {
		for n := range c {
			out <- n
		}
		wg.Done()
	}
	wg.Add(len(cs))
	for _, c := range cs {
		go output(c)
	}
	go func() {
		wg.Wait()
		close(out)
	}()
	return out
}

func handle(err error) {
	if err != nil {
		logging.Fatal("dean failed", logging.Err(err))
	}
}

type Config struct {
	Db                 string        `env:"CHATBASE_DATABASE,required"`
	User               string        `env:"CHATBASE_USER,required"`
	Password           string        `env:"CHATBASE_PASSWORD"`
	Host               string        `env:"CHATBASE_HOST,required"`
	Port               string        `env:"CHATBASE_PORT,required"`
	SSLMode            string        `env:"CHATBASE_SSLMODE" envDefault:"disable"`
	Botserver          string        `env:"BOTSERVER_URL,required"`
	Codes              []string      `env:"DEAN_FB_CODES,required" envSeparator:","`
	ErrorTags          []string      `env:"DEAN_ERROR_TAGS,required" envSeparator:","`
	TimeoutBlacklist   []string      `env:"DEAN_TIMEOUT_BLACKLIST,required" envSeparator:","`
	ErrorInterval      string        `env:"DEAN_ERROR_INTERVAL,required"`
	BlockedInterval    string        `env:"DEAN_BLOCKED_INTERVAL,required"`
	RespondingInterval string        `env:"DEAN_RESPONDING_INTERVAL,required"`
	RespondingGrace    string        `env:"DEAN_RESPONDING_GRACE,required"`
	RetryMaxAttempts   int           `env:"DEAN_RETRY_MAX_ATTEMPTS,required"`
	Queries            string        `env:"DEAN_QUERIES,required"`
	SendDelay          time.Duration `env:"DEAN_SEND_DELAY,required"`
	FollowUpMin        string        `env:"DEAN_FOLLOWUP_MIN,required"`
	FollowUpMax        string        `env:"DEAN_FOLLOWUP_MAX,required"`
	FollowUpPlatforms  []string      `env:"DEAN_FOLLOWUP_PLATFORMS,required" envSeparator:","`
	PaymentGrace             string        `env:"DEAN_PAYMENT_GRACE,required"`
	PaymentInterval          string        `env:"DEAN_PAYMENT_INTERVAL,required"`
	PaymentMaxAttempts       int           `env:"DEAN_PAYMENT_MAX_ATTEMPTS,required"`
	TimeoutMaxPast           string        `env:"DEAN_TIMEOUT_MAX_PAST,required"`
	TimeoutMaxAttempts       int           `env:"DEAN_TIMEOUT_MAX_ATTEMPTS,required"`
	SpammerExternalEventsMax int           `env:"DEAN_SPAMMER_EXTERNAL_EVENTS_MAX,required"`
}

// Platforms dean knows how to address. Anything else in a platform list is a
// typo, and must stop dean rather than silently match nothing.
var knownPlatforms = map[string]bool{"messenger": true, "whatsapp": true}

// An allowlist of platforms that receive follow-ups. An empty list is refused
// rather than read as "none": it is indistinguishable from a mis-set variable.
// To stop follow-ups everywhere, drop `followups` from the CronJob's queries.
func parseFollowUpPlatforms(raw []string) ([]string, error) {
	platforms := []string{}
	for _, p := range raw {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		if !knownPlatforms[p] {
			return nil, fmt.Errorf("DEAN_FOLLOWUP_PLATFORMS: unknown platform %q (known: messenger, whatsapp)", p)
		}
		platforms = append(platforms, p)
	}
	if len(platforms) == 0 {
		return nil, fmt.Errorf("DEAN_FOLLOWUP_PLATFORMS is empty: list at least one of messenger, whatsapp, or remove `followups` from DEAN_QUERIES")
	}
	return platforms, nil
}

func send(cfg *Config, client *http.Client, e *ExternalEvent) error {

	body, err := json.Marshal(e)
	if err != nil {
		return err
	}

	req, err := http.NewRequest("POST", cfg.Botserver, bytes.NewBuffer(body))
	if err != nil {
		return err
	}

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Vlab-Poster", "dean")

	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	// Neither this function nor the botparty.Send it mirrors ever closed the
	// response body, so every synthetic post leaked its connection to hermes.
	// Closing it brings dean in line with the new local posters in dinersclub and
	// message-worker.
	defer resp.Body.Close()

	code := resp.StatusCode
	if code != 200 {
		err := fmt.Errorf("Non 200 response from Botserver: %v", code)
		slog.Error("botserver rejected event", append(eventAttrs(e), slog.Int("status", code), logging.Err(err))...)
		return err
	}

	return nil
}

// eventAttrs identifies an emitted event by the conversation and the event
// type. The event's value is never logged: it can hold survey content.
func eventAttrs(e *ExternalEvent) []any {
	attrs := []any{
		slog.String("user_id", e.User),
		slog.String("account_id", e.AccountID),
		slog.String("platform", e.Platform),
	}
	if e.Event != nil {
		attrs = append(attrs, slog.String("event_type", e.Event.Type))
	}
	return attrs
}

func process(cfg *Config, ch <-chan *ExternalEvent) {
	client := &http.Client{}

	counter := 0
	for e := range ch {
		err := send(cfg, client, e)
		handle(err)
		slog.Info("event sent", eventAttrs(e)...)
		counter += 1
		time.Sleep(cfg.SendDelay)
	}
	slog.Info("dean run finished", slog.Int("events_sent", counter))
}

func buildDSN(user, password, host, port, db, sslmode string) string {
	u := &url.URL{
		Scheme: "postgresql",
		Host:   net.JoinHostPort(host, port),
		Path:   "/" + db,
	}
	if password != "" {
		u.User = url.UserPassword(user, password)
	} else {
		u.User = url.User(user)
	}
	u.RawQuery = "sslmode=" + url.QueryEscape(sslmode)
	return u.String()
}

func getConn(cfg *Config) *pgxpool.Pool {
	conString := buildDSN(cfg.User, cfg.Password, cfg.Host, cfg.Port, cfg.Db, cfg.SSLMode)
	config, err := pgxpool.ParseConfig(conString)
	handle(err)

	ctx := context.Background()
	pool, err := pgxpool.ConnectConfig(ctx, config)
	handle(err)

	return pool
}

func getQueries(cfg *Config, pool *pgxpool.Pool) []<-chan *ExternalEvent {
	lookup := map[string]Query{
		"respondings": Respondings,
		"blocked":     Blocked,
		"errored":     Errored,
		"timeouts":    Timeouts,
		"followups":   FollowUps,
		"payments":    Payments,
		"spammers":    Spammers,
	}
	queries := strings.Split(cfg.Queries, ",")
	chans := []<-chan *ExternalEvent{}
	for _, q := range queries {
		chans = append(chans, lookup[q](cfg, pool))
	}
	return chans
}

func main() {
	if err := logging.Init("dean", os.Getenv("LOG_LEVEL")); err != nil {
		logging.Fatal("dean cannot start", logging.Err(err))
	}

	cfg := &Config{}
	err := env.Parse(cfg)
	handle(err)

	cfg.FollowUpPlatforms, err = parseFollowUpPlatforms(cfg.FollowUpPlatforms)
	handle(err)

	pool := getConn(cfg)
	defer pool.Close()

	ch := merge(getQueries(cfg, pool)...)
	process(cfg, ch)
}
