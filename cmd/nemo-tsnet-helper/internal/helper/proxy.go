package helper

import (
	"context"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
)

const bridgeTokenHeader = "X-Nemo-Bridge-Token"

var forwardedHeaders = []string{
	"X-Nemo-Device-Id", "X-Nemo-Timestamp", "X-Nemo-Nonce",
	"X-Nemo-Signature", "X-Nemo-Owner-Sub",
}

type PeerAuthorizer func(context.Context, string) (bool, error)

func NewProxy(bridgeURL string, token string, allowedTags []string, authorize PeerAuthorizer) (*httputil.ReverseProxy, error) {
	if err := ValidateBridgeURL(bridgeURL); err != nil {
		return nil, err
	}
	u, err := url.Parse(bridgeURL)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(token) == "" {
		return nil, ErrEmptyBridgeToken
	}
	proxy := httputil.NewSingleHostReverseProxy(u)
	base := proxy.Director
	proxy.Director = func(req *http.Request) {
		// Never forward a token supplied by an overlay client.
		req.Header.Del(bridgeTokenHeader)
		original := make(http.Header, len(forwardedHeaders))
		for _, header := range forwardedHeaders {
			if values, ok := req.Header[http.CanonicalHeaderKey(header)]; ok {
				original[http.CanonicalHeaderKey(header)] = append([]string(nil), values...)
			}
		}
		base(req)
		for header, values := range original {
			req.Header[header] = values
		}
		req.Header.Set(bridgeTokenHeader, token)
	}
	proxy.FlushInterval = -1
	if allowedTags == nil {
		return proxy, nil
	}
	if authorize == nil {
		return nil, ErrPeerAuthorizerRequired
	}
	return proxy, nil
}

// ProxyHandler applies an optional fail-closed peer-tag policy before proxying.
func ProxyHandler(proxy http.Handler, allowedTags []string, authorize PeerAuthorizer) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if allowedTags != nil {
			if authorize == nil {
				http.Error(w, "peer identity unavailable", http.StatusForbidden)
				return
			}
			ok, err := authorize(r.Context(), r.RemoteAddr)
			if err != nil || !ok {
				http.Error(w, "peer identity not allowed", http.StatusForbidden)
				return
			}
		}
		proxy.ServeHTTP(w, r)
	})
}
