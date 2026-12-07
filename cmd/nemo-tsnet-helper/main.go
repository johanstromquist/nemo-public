package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"

	"github.com/johanstromquist/nemo-public/cmd/nemo-tsnet-helper/internal/helper"
)

const maxConfigBytes = 64 << 10

func main() {
	if err := run(os.Stdin, os.Stdout); err != nil {
		os.Exit(1)
	}
}

func run(input io.Reader, output io.Writer) error {
	reader := bufio.NewReader(input)
	limited := &io.LimitedReader{R: reader, N: maxConfigBytes + 1}
	decoder := json.NewDecoder(limited)
	var cfg helper.Config
	if err := decoder.Decode(&cfg); err != nil {
		return writeConfigError(output, fmt.Errorf("decode config: %w", err))
	}
	if decoder.InputOffset() > maxConfigBytes {
		return writeConfigError(output, errors.New("configuration exceeds size limit"))
	}
	if err := cfg.Validate(); err != nil {
		return writeConfigError(output, err)
	}
	enc := json.NewEncoder(output)
	if err := enc.Encode(helper.Status{Type: "status", State: "starting"}); err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	cancelOnStdinEOF(reader, cancel)
	return helper.Run(ctx, cfg, enc)
}

func cancelOnStdinEOF(input io.Reader, cancel context.CancelFunc) {
	go func() {
		_, _ = io.Copy(io.Discard, input)
		cancel()
	}()
}

func writeConfigError(output io.Writer, err error) error {
	// Do not echo configuration or parser errors because they may contain secrets.
	_ = json.NewEncoder(output).Encode(helper.Status{Type: "status", State: "error", Error: "invalid or unavailable helper configuration"})
	return err
}
