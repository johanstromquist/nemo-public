package helper

import (
	"fmt"
	"net/url"
	"strings"
)

// Config is delivered as one newline-terminated JSON object on stdin. Keep
// credentials out of argv and status output.
type Config struct {
	ControlURL      string   `json:"controlUrl"`
	Hostname        string   `json:"hostname"`
	StateDir        string   `json:"stateDir"`
	AuthKey         string   `json:"authKey,omitempty"`
	BridgeURL       string   `json:"bridgeUrl"`
	BridgeToken     string   `json:"bridgeToken"`
	AllowedPeerTags []string `json:"allowedPeerTags,omitempty"`
}

func (c Config) Validate() error {
	if strings.TrimSpace(c.ControlURL) == "" || strings.TrimSpace(c.Hostname) == "" || strings.TrimSpace(c.StateDir) == "" || c.BridgeToken == "" {
		return fmt.Errorf("controlUrl, hostname, stateDir, and bridgeToken are required")
	}
	control, err := url.ParseRequestURI(c.ControlURL)
	if err != nil || control.Host == "" || control.User != nil || (control.Scheme != "http" && control.Scheme != "https") {
		return fmt.Errorf("controlUrl must be an absolute URL")
	}
	if err := ValidateBridgeURL(c.BridgeURL); err != nil {
		return err
	}
	return nil
}

func ValidateBridgeURL(bridgeURL string) error {
	u, err := url.Parse(bridgeURL)
	if err != nil || u == nil || u.User != nil || u.Hostname() == "" || u.Port() == "" || u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("bridgeUrl must be an absolute loopback URL with an explicit port and no credentials, query, or fragment")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("bridgeUrl scheme must be http or https")
	}
	if host := u.Hostname(); host != "127.0.0.1" && host != "::1" {
		return fmt.Errorf("bridgeUrl host must be 127.0.0.1 or ::1")
	}
	return nil
}
