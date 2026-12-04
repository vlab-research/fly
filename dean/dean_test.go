package main

import (
	"net/url"
	"testing"
)

func TestBuildDSN(t *testing.T) {
	tests := []struct {
		name     string
		user     string
		password string
		host     string
		port     string
		db       string
		sslmode  string
		verify   func(t *testing.T, dsn string)
	}{
		{
			name:     "no password, default sslmode",
			user:     "chatroach",
			password: "",
			host:     "db.example.com",
			port:     "26257",
			db:       "chatroach",
			sslmode:  "disable",
			verify: func(t *testing.T, dsn string) {
				u, err := url.Parse(dsn)
				if err != nil {
					t.Fatalf("failed to parse DSN: %v", err)
				}
				if u.Scheme != "postgresql" {
					t.Errorf("expected scheme postgresql, got %s", u.Scheme)
				}
				username := u.User.Username()
				if username != "chatroach" {
					t.Errorf("expected user chatroach, got %s", username)
				}
				if pass, ok := u.User.Password(); ok {
					t.Errorf("expected no password, got %s", pass)
				}
				if u.Path != "/chatroach" {
					t.Errorf("expected path /chatroach, got %s", u.Path)
				}
				if u.RawQuery != "sslmode=disable" {
					t.Errorf("expected sslmode=disable, got %s", u.RawQuery)
				}
			},
		},
		{
			name:     "password with special characters",
			user:     "chatroach",
			password: "p@ss:w/rd?#%",
			host:     "db.example.com",
			port:     "26257",
			db:       "chatroach",
			sslmode:  "require",
			verify: func(t *testing.T, dsn string) {
				u, err := url.Parse(dsn)
				if err != nil {
					t.Fatalf("failed to parse DSN: %v", err)
				}
				pass, ok := u.User.Password()
				if !ok {
					t.Errorf("expected password, got none")
				}
				if pass != "p@ss:w/rd?#%" {
					t.Errorf("expected password p@ss:w/rd?#%%, got %s", pass)
				}
				if u.RawQuery != "sslmode=require" {
					t.Errorf("expected sslmode=require, got %s", u.RawQuery)
				}
			},
		},
		{
			name:     "password with spaces",
			user:     "chatroach",
			password: "my pass word",
			host:     "db.example.com",
			port:     "26257",
			db:       "chatroach",
			sslmode:  "prefer",
			verify: func(t *testing.T, dsn string) {
				u, err := url.Parse(dsn)
				if err != nil {
					t.Fatalf("failed to parse DSN: %v", err)
				}
				pass, ok := u.User.Password()
				if !ok {
					t.Errorf("expected password, got none")
				}
				if pass != "my pass word" {
					t.Errorf("expected password 'my pass word', got %s", pass)
				}
			},
		},
		{
			name:     "empty password",
			user:     "chatroach",
			password: "",
			host:     "db.example.com",
			port:     "26257",
			db:       "chatroach",
			sslmode:  "disable",
			verify: func(t *testing.T, dsn string) {
				u, err := url.Parse(dsn)
				if err != nil {
					t.Fatalf("failed to parse DSN: %v", err)
				}
				if pass, ok := u.User.Password(); ok {
					t.Errorf("expected no password, got %s", pass)
				}
			},
		},
		{
			name:     "sslmode verify-full",
			user:     "root",
			password: "secret",
			host:     "db.example.com",
			port:     "26257",
			db:       "chatroach",
			sslmode:  "verify-full",
			verify: func(t *testing.T, dsn string) {
				u, err := url.Parse(dsn)
				if err != nil {
					t.Fatalf("failed to parse DSN: %v", err)
				}
				if u.RawQuery != "sslmode=verify-full" {
					t.Errorf("expected sslmode=verify-full, got %s", u.RawQuery)
				}
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dsn := buildDSN(tt.user, tt.password, tt.host, tt.port, tt.db, tt.sslmode)
			tt.verify(t, dsn)
		})
	}
}
