package main

import (
	"context"
	"io"
	"testing"
	"time"
)

func TestStdinEOFRequestsShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reader, writer := io.Pipe()
	cancelOnStdinEOF(reader, cancel)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("stdin EOF did not request shutdown")
	}
}
