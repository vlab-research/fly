package main

import (
	"context"
	"log/slog"
	"os"
	"net"
	"net/url"
	"time"

	"github.com/caarlos0/env/v6"
	"github.com/jackc/pgx/v4/pgxpool"
	"github.com/vlab-research/fly/logging"
	"github.com/vlab-research/spine"
)

type Config struct {
	Db               string        `env:"CHATBASE_DATABASE,required"`
	User             string        `env:"CHATBASE_USER,required"`
	Password         string        `env:"CHATBASE_PASSWORD"`
	Host             string        `env:"CHATBASE_HOST,required"`
	Port             string        `env:"CHATBASE_PORT,required"`
	SSLMode          string        `env:"CHATBASE_SSLMODE" envDefault:"disable"`
	KafkaBrokers     string        `env:"KAFKA_BROKERS,required"`
	KafkaPollTimeout time.Duration `env:"KAFKA_POLL_TIMEOUT,required"`
	Topic            string        `env:"KAFKA_TOPIC,required"`
	Group            string        `env:"KAFKA_GROUP,required"`
	BatchSize        int           `env:"SCRIBBLE_BATCH_SIZE,required"`
	ChunkSize        int           `env:"SCRIBBLE_CHUNK_SIZE,required"`
	Destination      string        `env:"SCRIBBLE_DESTINATION,required"`
	Handlers         string        `env:"SCRIBBLE_ERROR_HANDLERS,required"`
	StrictMode       bool          `env:"SCRIBBLE_STRICT_MODE" envDefault:"true"`
}

func monitor(errs <-chan error) {
	e := <-errs
	logging.Fatal("scribble failed", logging.Err(e))
}

func checkError(err error) {
	// TODO: add acceptable errors?
	logging.Fatal("scribble failed", logging.Err(err))
}

func handle(err error) {
	if err != nil {
		logging.Fatal("scribble failed", logging.Err(err))
	}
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

func getPool(cfg *Config) *pgxpool.Pool {
	conString := buildDSN(cfg.User, cfg.Password, cfg.Host, cfg.Port, cfg.Db, cfg.SSLMode)
	config, err := pgxpool.ParseConfig(conString)
	handle(err)

	config.MaxConns = int32(32)

	ctx := context.Background()
	pool, err := pgxpool.ConnectConfig(ctx, config)
	handle(err)

	return pool
}

func getMarshaller(cfg *Config, pool *pgxpool.Pool) Scribbler {
	name := cfg.Destination

	marshallers := map[string]func(*pgxpool.Pool) Scribbler{
		"states":    NewStateScribbler,
		"responses": NewResponseScribbler,
		"messages":  NewMessageScribbler,
		"chat-log":  NewChatLogScribbler,
	}

	fn, ok := marshallers[name]
	if !ok {
		logging.Fatal("no marshaller for destination", slog.String("destination", name))
	}
	return fn(pool)
}

func getConfig() Config {
	cfg := Config{}
	err := env.Parse(&cfg)
	handle(err)
	if cfg.Handlers != "" && cfg.ChunkSize != 1 {
		logging.Fatal("error handlers need a chunk size of 1", slog.Int("chunk_size", cfg.ChunkSize))
	}
	return cfg
}

func main() {
	if err := logging.Init("scribble", os.Getenv("LOG_LEVEL")); err != nil {
		logging.Fatal("scribble cannot start", logging.Err(err))
	}

	cfg := getConfig()

	pool := getPool(&cfg)

	c := spine.NewKafkaConsumer(cfg.Topic, cfg.KafkaBrokers, cfg.Group,
		cfg.KafkaPollTimeout, cfg.BatchSize, cfg.ChunkSize)

	// monitor errors, with handling as per config
	errs := make(chan error)
	go monitor(HandleErrors(errs, getHandlers(&cfg)))

	// Write forever
	// getwriter takes the struct, not marshalwriteable
	writer := GetWriter(getMarshaller(&cfg, pool), &cfg)
	slog.Info("scribble ready", slog.String("destination", cfg.Destination), slog.String("topic", cfg.Topic))
	for {
		c.SideEffect(writer.Write, checkError, errs)
	}
}
