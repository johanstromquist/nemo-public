package helper

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"tailscale.com/tsnet"
)

type Status struct {
	Type   string `json:"type"`
	State  string `json:"state"`
	IP     string `json:"ip,omitempty"`
	NodeID string `json:"nodeId,omitempty"`
	Error  string `json:"error,omitempty"`
}

func Run(ctx context.Context, cfg Config, output *json.Encoder) (runErr error) {
	defer func() {
		if runErr != nil {
			_ = output.Encode(Status{Type: "status", State: "error", Error: "helper could not start or continue the overlay service"})
		}
	}()
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return fmt.Errorf("create state directory: %w", err)
	}
	if err := os.Chmod(cfg.StateDir, 0o700); err != nil {
		return fmt.Errorf("secure state directory: %w", err)
	}
	stateDir, err := filepath.Abs(cfg.StateDir)
	if err != nil {
		return err
	}
	server := &tsnet.Server{
		Dir:        stateDir,
		Hostname:   cfg.Hostname,
		AuthKey:    cfg.AuthKey,
		ControlURL: cfg.ControlURL,
		Ephemeral:  false,
		UserLogf:   func(string, ...any) {},
		Logf:       func(string, ...any) {},
		// A nil Tun selects tsnet's userspace network stack. This helper does
		// not configure subnet routes, exit nodes, or route advertisements.
	}
	defer server.Close()
	status, err := server.Up(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	if ctx.Err() != nil {
		return nil
	}
	listener, err := server.Listen("tcp", ":443")
	if err != nil {
		return err
	}
	defer listener.Close()

	var ip, nodeID string
	if status != nil {
		if len(status.TailscaleIPs) > 0 {
			ip = status.TailscaleIPs[0].String()
		}
		if status.Self != nil {
			nodeID = string(status.Self.ID)
		}
	}
	if err := output.Encode(Status{Type: "status", State: "connected", IP: ip, NodeID: nodeID}); err != nil {
		return err
	}

	localClient, err := server.LocalClient()
	if err != nil {
		return err
	}
	authorize := PeerAuthorizer(func(ctx context.Context, remoteAddr string) (bool, error) {
		who, err := localClient.WhoIs(ctx, remoteAddr)
		if err != nil || who == nil || who.Node == nil {
			return false, err
		}
		return hasAllowedPeerTag(who.Node.Tags, cfg.AllowedPeerTags), nil
	})
	proxy, err := NewProxy(cfg.BridgeURL, cfg.BridgeToken, cfg.AllowedPeerTags, authorize)
	if err != nil {
		return err
	}
	httpServer := &http.Server{
		Handler:           ProxyHandler(proxy, cfg.AllowedPeerTags, authorize),
		ReadHeaderTimeout: 10 * time.Second,
	}
	return serveUntilContext(ctx, httpServer, listener)
}

func hasAllowedPeerTag(peerTags, allowedTags []string) bool {
	for _, peerTag := range peerTags {
		for _, allowedTag := range allowedTags {
			if peerTag == allowedTag {
				return true
			}
		}
	}
	return false
}

func serveUntilContext(ctx context.Context, httpServer *http.Server, listener net.Listener) error {
	serveErr := make(chan error, 1)
	go func() { serveErr <- httpServer.Serve(listener) }()
	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(shutdownCtx); err != nil {
			_ = httpServer.Close()
			return err
		}
		if err := <-serveErr; err != nil && err != http.ErrServerClosed {
			return err
		}
		return nil
	case err := <-serveErr:
		if err == http.ErrServerClosed {
			return nil
		}
		return err
	}
}
