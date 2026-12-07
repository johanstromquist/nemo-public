package main

import (
	"bytes"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"text/template"
)

const (
	templatePath = "/etc/headscale/config.yaml.template"
	configPath   = "/tmp/nemo-headscale-config.yaml"
	headscaleBin = "/ko-app/headscale"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "nemo-headscale-entrypoint:", err)
		os.Exit(1)
	}
}

func run() error {
	serverURL := strings.TrimSpace(os.Getenv("HEADSCALE_SERVER_URL"))
	parsedURL, err := url.Parse(serverURL)
	if err != nil || parsedURL.Scheme != "https" || parsedURL.Host == "" || parsedURL.User != nil {
		return fmt.Errorf("HEADSCALE_SERVER_URL must be an https URL with a host and no user information")
	}

	databaseType := valueOr("HEADSCALE_DATABASE_TYPE", "sqlite")
	if databaseType != "sqlite" && databaseType != "postgres" {
		return fmt.Errorf("HEADSCALE_DATABASE_TYPE must be sqlite or postgres")
	}
	tlsMode := valueOr("HEADSCALE_TLS_MODE", "acme")
	if tlsMode != "acme" && tlsMode != "proxy" {
		return fmt.Errorf("HEADSCALE_TLS_MODE must be acme or proxy")
	}
	if tlsMode == "acme" && valueOr("HEADSCALE_TLS_LETSENCRYPT_HOSTNAME", parsedURL.Hostname()) == "" {
		return fmt.Errorf("HEADSCALE_TLS_LETSENCRYPT_HOSTNAME is required when HEADSCALE_TLS_MODE=acme")
	}
	if tlsMode == "acme" && strings.TrimSpace(os.Getenv("HEADSCALE_TLS_LETSENCRYPT_HOSTNAME")) == "" {
		if err := os.Setenv("HEADSCALE_TLS_LETSENCRYPT_HOSTNAME", parsedURL.Hostname()); err != nil {
			return fmt.Errorf("set default ACME hostname: %w", err)
		}
	}

	source, err := os.ReadFile(templatePath)
	if err != nil {
		return fmt.Errorf("read config template: %w", err)
	}
	funcs := template.FuncMap{
		"env": func(name, fallback string) string { return valueOr(name, fallback) },
		"requiredEnv": func(name string) (string, error) {
			value := strings.TrimSpace(os.Getenv(name))
			if value == "" {
				return "", fmt.Errorf("%s is required", name)
			}
			return value, nil
		},
		"quote": strconv.Quote,
		"secretFile": func(path string) (string, error) {
			value, err := os.ReadFile(path)
			if err != nil {
				return "", fmt.Errorf("read configured secret file: %w", err)
			}
			secret := strings.TrimRight(string(value), "\r\n")
			if secret == "" {
				return "", fmt.Errorf("configured secret file is empty")
			}
			return secret, nil
		},
	}
	tmpl, err := template.New("headscale-config").Option("missingkey=error").Funcs(funcs).Parse(string(source))
	if err != nil {
		return fmt.Errorf("parse config template: %w", err)
	}
	var rendered bytes.Buffer
	if err := tmpl.Execute(&rendered, nil); err != nil {
		return fmt.Errorf("render config template: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(configPath), 0700); err != nil {
		return fmt.Errorf("prepare rendered config directory: %w", err)
	}
	if err := os.WriteFile(configPath, rendered.Bytes(), 0600); err != nil {
		return fmt.Errorf("write rendered config: %w", err)
	}

	args := []string{headscaleBin, "--config", configPath}
	args = append(args, os.Args[1:]...)
	return syscall.Exec(headscaleBin, args, os.Environ())
}

func valueOr(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}
