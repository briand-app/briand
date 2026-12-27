package mcpingress

import (
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	DefaultOAuthAuthorizeURL = "https://private.briand.app/oauth/authorize"
	MaxMCPRequestBytes       = 1 << 20 // 1 MiB transient payload cap
	peerChallengeTTL         = 60 * time.Second
	maxPeerChallenges        = 1024
)

// WorkerRoute resolves an opaque bearer token to a user's single-tenant TDX worker session.
// Never returns or stores DWN keys or plaintext transcripts.
type WorkerRoute struct {
	SessionID string
	RoundTrip func(frame TunnelFrame) (TunnelFrame, error)
	Evidence  AttestationEvidence
}

// TokenRouter validates opaque MCP OAuth bearer tokens and locates the target worker VM.
type TokenRouter interface {
	Resolve(tokenSHA256Hex string) (WorkerRoute, error)
}

type Metrics struct {
	RequestsTotal  atomic.Uint64
	AuthRejected   atomic.Uint64
	AttestRejected atomic.Uint64
	TunneledOK     atomic.Uint64
	PeerHandoffs   atomic.Uint64
}

type ServerConfig struct {
	Role              string // "leader" or "standby"
	CertStore         *VolatileCertStore
	Verifier          AttestationVerifier
	TokenRouter       TokenRouter
	OAuthAuthorizeURL string
	LocalKey          *ecdh.PrivateKey
	LocalQuoteHashHex string
	Now               func() time.Time
}

// IngressServer is the minimal memory-safe TLS 1.3 front door for `private-mcp.briand.app`.
// - Zero persistent disk writes.
// - Zero retained user DWN keys.
// - Zero cached MCP transcripts or sensitive request logs.
// - Interactive OAuth consent stays on `https://private.briand.app`.
type IngressServer struct {
	cfg            ServerConfig
	metrics        Metrics
	handler        http.Handler
	peerHandler    http.Handler
	challengeMu    sync.Mutex
	peerChallenges map[string]time.Time
}

func NewIngressServer(cfg ServerConfig) (*IngressServer, error) {
	if cfg.CertStore == nil || cfg.Verifier == nil || cfg.TokenRouter == nil || cfg.LocalKey == nil {
		return nil, errors.New("incomplete IngressServer configuration")
	}
	if err := validateQuoteHashHex(cfg.LocalQuoteHashHex, "LocalQuoteHashHex"); err != nil {
		return nil, err
	}
	if cfg.OAuthAuthorizeURL == "" {
		cfg.OAuthAuthorizeURL = DefaultOAuthAuthorizeURL
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	parsedAuth, err := url.Parse(cfg.OAuthAuthorizeURL)
	if err != nil || parsedAuth.Scheme != "https" || parsedAuth.Host == "" {
		return nil, errors.New("OAuthAuthorizeURL must be a valid https:// URL")
	}
	s := &IngressServer{
		cfg:            cfg,
		peerChallenges: make(map[string]time.Time),
	}
	publicMux := http.NewServeMux()
	publicMux.HandleFunc("/healthz", s.handleHealthz)
	publicMux.HandleFunc("/oauth/authorize", s.handleOAuthAuthorize)
	publicMux.HandleFunc("/mcp", s.handleMCP)
	s.handler = publicMux

	peerMux := http.NewServeMux()
	peerMux.HandleFunc("/internal/peer/challenge", s.handlePeerChallenge)
	peerMux.HandleFunc("/internal/peer/cert", s.handlePeerCert)
	s.peerHandler = peerMux
	return s, nil
}

// Handler returns the public HTTPS handler (`/healthz`, `/oauth/authorize`, `/mcp`).
// Peer certificate handoff routes are intentionally excluded from the public mux.
func (s *IngressServer) Handler() http.Handler {
	return s.handler
}

// PeerHandler returns the internal VPC-only handler for attested peer certificate handoff.
func (s *IngressServer) PeerHandler() http.Handler {
	return s.peerHandler
}

func (s *IngressServer) Metrics() *Metrics {
	return &s.metrics
}

func (s *IngressServer) TLSConfig() *tls.Config {
	return &tls.Config{
		MinVersion:     tls.VersionTLS13,
		GetCertificate: s.cfg.CertStore.GetCertificate,
	}
}

func (s *IngressServer) Close() {
	s.cfg.CertStore.Zeroize()
}

func (s *IngressServer) handleHealthz(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	hasCert, epoch := s.cfg.CertStore.Status()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"role":      s.cfg.Role,
		"hasCert":   hasCert,
		"certEpoch": epoch,
	})
}

func (s *IngressServer) handleOAuthAuthorize(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	target := s.cfg.OAuthAuthorizeURL
	if r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	http.Redirect(w, r, target, http.StatusFound)
}

func (s *IngressServer) handleMCP(w http.ResponseWriter, r *http.Request) {
	s.metrics.RequestsTotal.Add(1)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")

	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}

	auth := r.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "Bearer ") {
		s.metrics.AuthRejected.Add(1)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
		return
	}
	rawToken := strings.TrimSpace(strings.TrimPrefix(auth, "Bearer "))
	if len(rawToken) < 16 {
		s.metrics.AuthRejected.Add(1)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "unauthorized"})
		return
	}
	// Hash bearer token immediately so raw token never propagates further in router memory/logs.
	sum := sha256.Sum256([]byte(rawToken))
	tokenHash := hex.EncodeToString(sum[:])

	route, err := s.cfg.TokenRouter.Resolve(tokenHash)
	if err != nil {
		s.metrics.AuthRejected.Add(1)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid_token"})
		return
	}

	// Open a mutually attested tunnel into the user's single-tenant TDX worker BEFORE reading/forwarding body.
	tunnel, err := OpenAttestedTunnel(
		route.SessionID,
		s.cfg.LocalKey,
		s.cfg.LocalQuoteHashHex,
		route.Evidence,
		"worker",
		s.cfg.Verifier,
		true,
		s.cfg.Now(),
	)
	if err != nil {
		s.metrics.AttestRejected.Add(1)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "worker_attestation_failed"})
		return
	}
	defer tunnel.Zeroize()

	limited := io.LimitReader(r.Body, MaxMCPRequestBytes+1)
	payload, err := io.ReadAll(limited)
	if err != nil || len(payload) > MaxMCPRequestBytes {
		clearBytes(payload)
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "payload_too_large"})
		return
	}
	defer clearBytes(payload)

	reqFrame, err := tunnel.Seal(payload)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "tunnel_seal_failed"})
		return
	}
	respFrame, err := route.RoundTrip(reqFrame)
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "worker_unreachable"})
		return
	}
	respBody, err := tunnel.Open(respFrame)
	if err != nil {
		s.metrics.AttestRejected.Add(1)
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "tunnel_response_rejected"})
		return
	}
	defer clearBytes(respBody)

	s.metrics.TunneledOK.Add(1)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(respBody)
}

func (s *IngressServer) issuePeerChallenge() (string, time.Time, error) {
	raw := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, raw); err != nil {
		return "", time.Time{}, err
	}
	challenge := base64.RawURLEncoding.EncodeToString(raw)
	now := s.cfg.Now()
	expiresAt := now.Add(peerChallengeTTL)
	s.challengeMu.Lock()
	defer s.challengeMu.Unlock()
	for k, exp := range s.peerChallenges {
		if !now.Before(exp) {
			delete(s.peerChallenges, k)
		}
	}
	if len(s.peerChallenges) >= maxPeerChallenges {
		return "", time.Time{}, errors.New("peer challenge capacity reached")
	}
	s.peerChallenges[challenge] = expiresAt
	return challenge, expiresAt, nil
}

func (s *IngressServer) consumePeerChallenge(challenge string) bool {
	if challenge == "" {
		return false
	}
	now := s.cfg.Now()
	s.challengeMu.Lock()
	defer s.challengeMu.Unlock()
	exp, ok := s.peerChallenges[challenge]
	if !ok {
		return false
	}
	delete(s.peerChallenges, challenge)
	return now.Before(exp)
}

func (s *IngressServer) handlePeerChallenge(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	if s.cfg.Role != "leader" {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "not_leader"})
		return
	}
	challenge, expiresAt, err := s.issuePeerChallenge()
	if err != nil {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "challenge_unavailable"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"challengeB":  challenge,
		"expiresAtMs": expiresAt.UnixMilli(),
	})
}

func (s *IngressServer) handlePeerCert(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "method_not_allowed"})
		return
	}
	if s.cfg.Role != "leader" {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "not_leader"})
		return
	}
	var body struct {
		ChallengeB string              `json:"challengeB"`
		Evidence   AttestationEvidence `json:"evidence"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid_request"})
		return
	}
	if !s.consumePeerChallenge(body.ChallengeB) {
		s.metrics.AttestRejected.Add(1)
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "invalid_or_replayed_challenge"})
		return
	}
	pkt, err := s.cfg.CertStore.SealCertForPeer(body.Evidence, body.ChallengeB, s.cfg.Verifier, s.cfg.Now())
	if err != nil {
		s.metrics.AttestRejected.Add(1)
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "peer_attestation_failed"})
		return
	}
	s.metrics.PeerHandoffs.Add(1)
	writeJSON(w, http.StatusOK, pkt)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
