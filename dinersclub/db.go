package main

import (
	"context"
	"encoding/json"
	"net"
	"net/url"
	"strconv"

	"github.com/jackc/pgx/v4/pgxpool"
)

type User struct {
	Id string
}

type Credentials struct {
	Details *json.RawMessage
}

func buildDSN(user, password, host string, port int, db, sslmode string) string {
	u := &url.URL{
		Scheme: "postgresql",
		Host:   net.JoinHostPort(host, strconv.Itoa(port)),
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
	con := buildDSN(cfg.DbUser, cfg.DbPassword, cfg.DbHost, cfg.DbPort, cfg.DbName, cfg.DbSSLMode)
	config, err := pgxpool.ParseConfig(con)
	handle(err)

	config.MaxConns = int32(cfg.DbMaxConns)

	ctx := context.Background()
	pool, err := pgxpool.ConnectConfig(ctx, config)
	handle(err)

	return pool
}
