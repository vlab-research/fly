package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"
	_ "time/tzdata" // embed IANA timezone database so LoadLocation works in scratch/alpine images

	"github.com/vlab-research/exodus/api"
	"github.com/vlab-research/exodus/config"
	"github.com/vlab-research/exodus/db"
	"github.com/vlab-research/exodus/executor"
	"github.com/vlab-research/exodus/sender"
	"github.com/vlab-research/fly/logging"
)

func main() {
	mode := flag.String("mode", "executor", "Mode: api or executor")
	flag.Parse()

	if err := logging.Init("exodus", os.Getenv("LOG_LEVEL")); err != nil {
		logging.Fatal("exodus cannot start", logging.Err(err))
	}

	cfg, err := config.Load()
	if err != nil {
		logging.Fatal("failed to load config", logging.Err(err))
	}

	if err := cfg.Validate(*mode); err != nil {
		logging.Fatal("invalid config", slog.String("mode", *mode), logging.Err(err))
	}

	database, err := db.New(cfg.ConnectionString())
	if err != nil {
		logging.Fatal("failed to connect to database", logging.Err(err))
	}
	defer database.Close()

	switch *mode {
	case "api":
		runAPI(cfg, database)
	case "executor":
		runExecutor(cfg, database)
	default:
		logging.Fatal("invalid mode: must be api or executor", slog.String("mode", *mode))
	}
}

func runAPI(cfg *config.Config, database *db.DB) {
	server := api.New(database)

	// Graceful shutdown
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	serverErr := make(chan error, 1)
	go func() {
		addr := fmt.Sprintf(":%d", cfg.Port)
		slog.Info("api server starting", slog.String("addr", addr))
		serverErr <- server.Run(addr)
	}()

	select {
	case <-ctx.Done():
		slog.Info("api server shutting down")
	case err := <-serverErr:
		if err != nil {
			logging.Fatal("api server failed", logging.Err(err))
		}
		return
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := server.Shutdown(shutdownCtx); err != nil {
		logging.Fatal("api server shutdown failed", logging.Err(err))
	}

	slog.Info("api server stopped")
}

func runExecutor(cfg *config.Config, database *db.DB) {
	snd := sender.New(cfg.BotserverURL, cfg.RateLimit, cfg.DryRun)
	// db.DB implements both BailStore and QueryExecutor interfaces
	exec := executor.New(database, database, snd, cfg.MaxBailUsers)

	// SIGTERM (a job deadline or pod eviction) stops sending; the run in progress
	// saves the attempts it has made and is left unfinished.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cfg.DryRun {
		slog.Info("dry run: no bailouts will be sent")
	}

	if err := exec.Run(ctx); err != nil {
		logging.Fatal("executor failed", logging.Err(err))
	}
}
