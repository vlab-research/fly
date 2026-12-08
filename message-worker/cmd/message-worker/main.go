package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"syscall"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/vlab-research/burrow"
	"github.com/vlab-research/fly/logging"
	messageworker "github.com/vlab-research/fly/message-worker"
	"github.com/vlab-research/fly/message-worker/types"
)

func startHealthServer(port string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("ok"))
	})
	go func() {
		slog.Info("starting health server", slog.String("port", port))
		if err := http.ListenAndServe(":"+port, mux); err != nil {
			slog.Error("health server failed", logging.Err(err))
		}
	}()
}

func main() {
	if err := logging.Init("message-worker", os.Getenv("LOG_LEVEL")); err != nil {
		logging.Fatal("message-worker cannot start", logging.Err(err))
	}

	slog.Info("starting message-worker")

	healthPort := os.Getenv("HEALTH_PORT")
	if healthPort == "" {
		healthPort = "8081"
	}
	startHealthServer(healthPort)

	// Load configuration
	config, err := messageworker.LoadConfigFromEnv()
	if err != nil {
		logging.Fatal("failed to load configuration", logging.Err(err))
	}

	slog.Info("configuration loaded",
		slog.Any("kafka_brokers", config.KafkaBrokers),
		slog.String("group_id", config.KafkaGroupID),
		slog.String("facebook_graph_url", config.FacebookGraphURL),
		slog.Int("num_workers", config.NumWorkers))

	// Create context for initialization
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Initialize TokenStore
	var tokenStore messageworker.TokenStore
	tokenStore, err = messageworker.NewPostgresTokenStore(ctx, config.DatabaseURL, config.TokenCacheTTL)
	if err != nil {
		logging.Fatal("failed to create token store", logging.Err(err))
	}
	defer tokenStore.Close()
	slog.Info("token store initialized", slog.Duration("cache_ttl", config.TokenCacheTTL))

	// Create Kafka consumer
	consumer, err := kafka.NewConsumer(&kafka.ConfigMap{
		"bootstrap.servers":  joinStrings(config.KafkaBrokers, ","),
		"group.id":           config.KafkaGroupID,
		"auto.offset.reset":  config.KafkaAutoOffsetReset,
		"enable.auto.commit": false, // Burrow handles commits

		// Explicit rather than inherited, so the eviction budget is a number
		// someone chose. This is librdkafka's own default; it is the clock
		// that decides whether a slow send becomes a rebalance.
		"max.poll.interval.ms": 300000,
	})
	if err != nil {
		logging.Fatal("failed to create kafka consumer", logging.Err(err))
	}
	defer consumer.Close()

	// NOTE: the topic subscription happens through the burrow pool further
	// down, not here. See the pool.Subscribe call below.

	// Create Kafka producer for events
	eventProducer, err := messageworker.NewKafkaProducer(
		config.KafkaBrokers,
		config.KafkaEventTopic,
	)
	if err != nil {
		logging.Fatal("failed to create event producer", logging.Err(err))
	}
	// message-worker writes to chat-events directly, so the envelope guard is
	// this service's own responsibility -- nothing upstream stamps for it.
	eventProducer.WithStrictEnvelope(config.StrictEventEnvelope)
	defer eventProducer.Close()

	// Create platform clients map
	clients := make(map[types.PlatformType]messageworker.MessageSender)

	// Create Messenger client with proper Facebook Graph API integration
	messengerClient := messageworker.NewMessengerClient(config.FacebookGraphURL, tokenStore).
		WithRetryCodes(config.MessengerRetryCodes)
	clients[types.PlatformMessenger] = messengerClient
	slog.Info("registered Messenger client",
		slog.String("url", config.FacebookGraphURL),
		slog.Any("retry_codes", config.MessengerRetryCodes))

	// Create WhatsApp client (real Cloud API HTTP client)
	whatsappClient := messageworker.NewWhatsAppClient(config.WhatsAppGraphURL, tokenStore).
		WithRetryCodes(config.WhatsAppRetryCodes).
		WithProviders(config.Providers)
	clients[types.PlatformWhatsApp] = whatsappClient
	slog.Info("registered WhatsApp client",
		slog.String("url", config.WhatsAppGraphURL),
		slog.Any("retry_codes", config.WhatsAppRetryCodes),
		slog.Any("providers", providerNames(config.Providers)))

	// Create stub clients for platforms not yet implemented
	clients[types.PlatformInstagram] = messageworker.NewInstagramClient()
	slog.Info("registered Instagram client (stub)")

	clients[types.PlatformTelegram] = messageworker.NewTelegramClient()
	slog.Info("registered Telegram client (stub)")

	slog.Info("platform clients initialized", slog.Int("platforms", len(clients)))

	// Create worker with business logic
	// Retry behaviour comes from configuration. Until now Config read
	// MAX_RETRY_ATTEMPTS, INITIAL_BACKOFF_MS and MAX_BACKOFF_MS and then
	// dropped them: NewWorker took DefaultRetryConfig unconditionally, so
	// setting those variables did nothing.
	retryConfig := messageworker.RetryConfig{
		MaxAttempts:    config.MaxRetryAttempts,
		InitialBackoff: time.Duration(config.InitialBackoffMS) * time.Millisecond,
		MaxBackoff:     time.Duration(config.MaxBackoffMS) * time.Millisecond,
		MaxElapsed:     config.MaxRetryElapsed,
	}

	worker := messageworker.NewWorker(clients, eventProducer, config.BotserverURL).
		WithRetryConfig(retryConfig)
	slog.Info("worker initialized with botserver",
		slog.String("botserver_url", config.BotserverURL),
		slog.Int("retry_max_attempts", retryConfig.MaxAttempts),
		slog.Duration("retry_initial_backoff", retryConfig.InitialBackoff),
		slog.Duration("retry_max_backoff", retryConfig.MaxBackoff),
		slog.Duration("retry_max_elapsed", retryConfig.MaxElapsed))

	// Without a media store every media send goes by link, which fails on a
	// handle-only provider; that degrades those sends to ERROR rather than
	// stopping the worker for every other message.
	mediaStore, err := messageworker.NewPostgresMediaStore(ctx, config.DatabaseURL)
	if err != nil {
		slog.Error("failed to create media store, media will send by link only", logging.Err(err))
	} else {
		defer mediaStore.Close()
		worker = worker.WithMedia(mediaStore, tokenStore, config.MediaProviders, config.MediaHandleMargin)
	}
	slog.Info("media configured",
		slog.String("media_providers", config.MediaProviders.String()),
		slog.Duration("media_handle_margin", config.MediaHandleMargin))

	// Create Burrow pool for concurrent processing.
	//
	// Ordering is inherent as of burrow v0.2.0. Commands are keyed by user_id
	// (replybot/lib/index.js), and burrow processes a key on at most one worker
	// at a time -- so a user's messages reach the platform in the order the
	// state machine produced them, and a question cannot overtake the statement
	// that sets it up. There is no flag to forget to set.
	//
	// NUM_WORKERS is pool-wide and is pure concurrency: workers are bound to
	// nothing, so its value cannot change which worker sees which key.
	burrowConfig := burrow.DefaultConfig(slogZap())
	burrowConfig.NumWorkers = config.NumWorkers
	burrowConfig.CommitInterval = 5 * time.Second
	burrowConfig.CommitBatchSize = 1000

	// Buffered work is uncommitted, and redelivery here means re-sending to
	// real people, so keep the bound small. 10 x NUM_WORKERS jobs may wait;
	// beyond that the poll loop waits, which means every worker is busy and
	// the buffer behind them is full.
	burrowConfig.QueueSizePerWorker = 10

	pool, err := burrow.NewPool(consumer, burrowConfig)
	if err != nil {
		logging.Fatal("failed to create burrow pool", logging.Err(err))
	}

	// Subscribe THROUGH THE POOL. burrow's rebalance callback is private and
	// cannot be supplied from outside, so consumer.SubscribeTopics(topic, nil)
	// leaves the pool blind to rebalances: it would not commit what it had
	// finished before losing a partition, and every rolling deploy would
	// replay the uncommitted window as duplicate sends to real people.
	if err := pool.Subscribe([]string{config.KafkaCommandTopic}); err != nil {
		logging.Fatal("failed to subscribe to topics", logging.Err(err))
	}
	slog.Info("subscribed to command topic", slog.String("topic", config.KafkaCommandTopic))

	// Setup graceful shutdown
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)

	go func() {
		sig := <-sigChan
		slog.Info("shutdown signal received", slog.String("signal", sig.String()))
		cancel()
	}()

	processFunc := func(ctx context.Context, msg *kafka.Message) error {
		rec := messageworker.Record{
			Partition: msg.TopicPartition.Partition,
			Offset:    int64(msg.TopicPartition.Offset),
			Value:     msg.Value,
		}
		if msg.TopicPartition.Topic != nil {
			rec.Topic = *msg.TopicPartition.Topic
		}
		return worker.HandleRecord(ctx, rec)
	}

	// Run the pool (blocks until context cancelled)
	slog.Info("starting message processing", slog.Int("workers", config.NumWorkers))
	if err := pool.Run(ctx, processFunc); err != nil && err != context.Canceled {
		logging.Fatal("pool error", logging.Err(err))
	}

	slog.Info("message-worker stopped gracefully")
}

// providerNames lists the configured provider names, sorted. The map's values
// are API roots; the names are enough for the startup line.
func providerNames(m map[messageworker.Provider]string) []string {
	names := make([]string, 0, len(m))
	for p := range m {
		names = append(names, string(p))
	}
	sort.Strings(names)
	return names
}

// Helper function for joining strings
func joinStrings(strs []string, sep string) string {
	if len(strs) == 0 {
		return ""
	}
	result := strs[0]
	for i := 1; i < len(strs); i++ {
		result += sep + strs[i]
	}
	return result
}
