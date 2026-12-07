package helper

import "errors"

var (
	ErrEmptyBridgeToken       = errors.New("bridge token is required")
	ErrPeerAuthorizerRequired = errors.New("peer authorizer is required when allowedPeerTags is configured")
)
