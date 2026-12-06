package config

import (
	"fmt"
	"net"
	"net/url"
	"time"

	"github.com/caarlos0/env/v6"
)

// Config holds all configuration for the exodus service
type Config struct {
	// Database
	DbName     string `env:"CHATBASE_DATABASE" envDefault:"chatroach"`
	DbHost     string `env:"CHATBASE_HOST" envDefault:"localhost"`
	DbPort     int    `env:"CHATBASE_PORT" envDefault:"5433"`
	DbUser     string `env:"CHATBASE_USER" envDefault:"root"`
	DbPassword string `env:"CHATBASE_PASSWORD" envDefault:""`
	DbSSLMode  string `env:"CHATBASE_SSLMODE" envDefault:"disable"`

	// Botserver
	BotserverURL string `env:"BOTSERVER_URL" envDefault:"http://localhost:8080/synthetic"`

	// Executor settings
	RateLimit    time.Duration `env:"EXODUS_RATE_LIMIT" envDefault:"1s"`
	MaxBailUsers int           `env:"EXODUS_MAX_BAIL_USERS" envDefault:"100000"`

	// API settings
	Port int `env:"PORT" envDefault:"8080"`

	// Operational
	DryRun bool `env:"DRY_RUN" envDefault:"false"`
}

// Load parses configuration from environment variables
func Load() (*Config, error) {
	cfg := &Config{}
	if err := env.Parse(cfg); err != nil {
		return nil, fmt.Errorf("failed to parse config: %w", err)
	}
	return cfg, nil
}

func buildDSN(user, password, host string, port int, db, sslmode string) string {
	u := &url.URL{
		Scheme: "postgresql",
		Host:   net.JoinHostPort(host, fmt.Sprintf("%d", port)),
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

// ConnectionString returns the database connection string
func (c *Config) ConnectionString() string {
	return buildDSN(c.DbUser, c.DbPassword, c.DbHost, c.DbPort, c.DbName, c.DbSSLMode)
}

// Validate checks if the configuration is valid for the given mode
func (c *Config) Validate(mode string) error {
	if mode == "executor" && c.BotserverURL == "" {
		return fmt.Errorf("BOTSERVER_URL is required in executor mode")
	}
	if mode == "api" && c.Port == 0 {
		return fmt.Errorf("PORT is required in API mode")
	}
	return nil
}
