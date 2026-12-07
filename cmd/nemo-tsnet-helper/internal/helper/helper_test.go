package helper

import (
	"bufio"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestBridgeURLIsRestrictedToLoopback(t *testing.T) {
	for _, target := range []string{"http://127.0.0.1:3000", "https://[::1]:444/path"} {
		if err := ValidateBridgeURL(target); err != nil {
			t.Errorf("ValidateBridgeURL(%q): %v", target, err)
		}
	}
	for _, target := range []string{
		"http://localhost:3000", "http://192.0.2.1:3000", "http://127.0.0.2:3000", "http://127.0.0.1", "http://user@127.0.0.1:3000", "file:///tmp/bridge",
	} {
		if err := ValidateBridgeURL(target); err == nil {
			t.Errorf("ValidateBridgeURL(%q) unexpectedly succeeded", target)
		}
	}
}

func TestReverseProxyReplacesBridgeTokenAndPreservesSignedHeaders(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get(bridgeTokenHeader); got != "private-token" {
			t.Errorf("bridge token = %q", got)
		}
		for _, header := range forwardedHeaders {
			if got := r.Header.Values(header); len(got) != 1 || got[0] != "value-"+header {
				t.Errorf("%s values = %#v", header, got)
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	proxy, err := NewProxy(upstream.URL, "private-token", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodGet, "http://overlay/events", nil)
	request.Header.Set(bridgeTokenHeader, "attacker-token")
	for _, header := range forwardedHeaders {
		request.Header.Set(header, "value-"+header)
	}
	response := httptest.NewRecorder()
	proxy.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("status = %d", response.Code)
	}
}

func TestPeerTagPolicyFailsClosed(t *testing.T) {
	proxy := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	for _, tc := range []struct {
		name      string
		authorize PeerAuthorizer
		want      int
	}{
		{name: "missing authorizer", want: http.StatusForbidden},
		{name: "lookup failure", authorize: func(context.Context, string) (bool, error) { return false, io.ErrUnexpectedEOF }, want: http.StatusForbidden},
		{name: "unlisted peer", authorize: func(context.Context, string) (bool, error) { return false, nil }, want: http.StatusForbidden},
		{name: "authorized peer", authorize: func(context.Context, string) (bool, error) { return true, nil }, want: http.StatusNoContent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler := ProxyHandler(proxy, []string{"tag:nemo-hub"}, tc.authorize)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "http://overlay/", nil))
			if response.Code != tc.want {
				t.Fatalf("status = %d, want %d", response.Code, tc.want)
			}
		})
	}
	handler := ProxyHandler(proxy, []string{}, func(context.Context, string) (bool, error) {
		return hasAllowedPeerTag(nil, []string{}), nil
	})
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "http://overlay/", nil))
	if response.Code != http.StatusForbidden {
		t.Fatalf("empty configured tag list status = %d, want %d", response.Code, http.StatusForbidden)
	}
}

func TestPeerTagMatcherRequiresExactAllowedTag(t *testing.T) {
	if !hasAllowedPeerTag([]string{"tag:nemo-hub", "tag:other"}, []string{"tag:nemo-hub"}) {
		t.Fatal("expected allowed tag to match")
	}
	if hasAllowedPeerTag([]string{"tag:nemo-hub-extra"}, []string{"tag:nemo-hub"}) {
		t.Fatal("accepted a non-exact peer tag")
	}
}

func TestProxyFlushesSSEImmediately(t *testing.T) {
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: ready\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		<-release
	}))
	defer upstream.Close()
	defer close(release)
	proxy, err := NewProxy(upstream.URL, "token", nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	proxyServer := httptest.NewServer(proxy)
	defer proxyServer.Close()
	client := &http.Client{Timeout: 2 * time.Second}
	responseCh := make(chan *http.Response, 1)
	errCh := make(chan error, 1)
	go func() {
		response, err := client.Get(proxyServer.URL + "/events")
		if err != nil {
			errCh <- err
			return
		}
		responseCh <- response
	}()
	// The transport is configured for immediate streaming, and this read must
	// complete while the upstream handler is still waiting to send its next event.
	if proxy.FlushInterval != -1 {
		t.Fatalf("FlushInterval = %v, want -1", proxy.FlushInterval)
	}
	select {
	case err := <-errCh:
		t.Fatal(err)
	case response := <-responseCh:
		defer response.Body.Close()
		line, err := bufio.NewReader(response.Body).ReadString('\n')
		if err != nil || line != "data: ready\n" {
			t.Fatalf("first streamed line = %q, err=%v", line, err)
		}
	case <-time.After(time.Second):
		t.Fatal("SSE data was buffered until upstream completed")
	}
}

func TestServeUntilContextShutsDownListener(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	ctx, cancel := context.WithCancel(context.Background())
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") })}
	done := make(chan error, 1)
	go func() { done <- serveUntilContext(ctx, server, listener) }()
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serveUntilContext: %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("server did not stop after context cancellation")
	}
	if conn, err := net.DialTimeout("tcp", address, 100*time.Millisecond); err == nil {
		_ = conn.Close()
		t.Fatal("listener remained open after shutdown")
	}
}

func TestConfigRequiresBridgeTokenAndControlURL(t *testing.T) {
	cfg := Config{ControlURL: "https://control.example", Hostname: "nemo", StateDir: "/tmp/nemo", BridgeURL: "http://127.0.0.1:3000"}
	if cfg.Validate() == nil {
		t.Fatal("expected missing bridge token to fail validation")
	}
	cfg.BridgeToken = "token"
	if err := cfg.Validate(); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
}
