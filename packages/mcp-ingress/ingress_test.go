package mcpingress

import (
	"bytes"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type stubElector struct{ leader bool }

func (e stubElector) IsLeader() bool { return e.leader }

type stubIssuer struct {
	calls atomic.Int32
}

func (i *stubIssuer) Issue(epoch uint64) (CertMaterial, error) {
	i.calls.Add(1)
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return CertMaterial{}, err
	}
	now := time.Now()
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(int64(epoch)),
		Subject:      pkix.Name{CommonName: "private-mcp.briand.app"},
		DNSNames:     []string{"private-mcp.briand.app", "127.0.0.1"},
		NotBefore:    now.Add(-time.Minute),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		return CertMaterial{}, err
	}
	keyDER, err := x509.MarshalECPrivateKey(priv)
	if err != nil {
		return CertMaterial{}, err
	}
	return CertMaterial{
		CertPEM:   pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		KeyPEM:    pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}),
		Epoch:     epoch,
		ExpiresAt: tmpl.NotAfter,
	}, nil
}

type stubVerifier struct{ expectedMrOwner string }

func (v stubVerifier) Verify(ev AttestationEvidence, expectedRole string, _ time.Time) (string, error) {
	if ev.Role != expectedRole {
		return "", errors.New("role mismatch")
	}
	if ev.MrOwner != v.expectedMrOwner {
		return "", errors.New("mr_owner mismatch")
	}
	if ev.Quote == "tampered" {
		return "", errors.New("quote tampered")
	}
	sum := sha256.Sum256([]byte(ev.Quote))
	return hex.EncodeToString(sum[:]), nil
}

type stubRouter struct{ routes map[string]WorkerRoute }

func (r stubRouter) Resolve(tokenHash string) (WorkerRoute, error) {
	route, ok := r.routes[tokenHash]
	if !ok {
		return WorkerRoute{}, errors.New("not found")
	}
	return route, nil
}

func makeEvidence(priv *ecdh.PrivateKey, sessionID, role, mrOwner string) AttestationEvidence {
	return AttestationEvidence{
		Quote:           base64.RawURLEncoding.EncodeToString([]byte("quote-" + sessionID + "-" + role)),
		MrOwner:         mrOwner,
		MrTd:            strings.Repeat("11", 48),
		PublicKeyX25519: base64.RawURLEncoding.EncodeToString(priv.PublicKey().Bytes()),
		SessionID:       sessionID,
		Role:            role,
	}
}

func TestVolatileCertLeaderRenewalAndAttestedPeerHandoff(t *testing.T) {
	issuer := &stubIssuer{}
	leaderStore := NewVolatileCertStore()
	standbyStore := NewVolatileCertStore()
	verifier := stubVerifier{expectedMrOwner: "aa"}

	// Standby replica MUST NOT trigger ACME issuance.
	renewed, err := standbyStore.RenewIfLeader(stubElector{leader: false}, issuer, time.Hour, time.Now())
	if err != nil || renewed || issuer.calls.Load() != 0 {
		t.Fatalf("standby should not renew cert: renewed=%v err=%v calls=%d", renewed, err, issuer.calls.Load())
	}

	// Leader issues once and caches in RAM.
	renewed, err = leaderStore.RenewIfLeader(stubElector{leader: true}, issuer, time.Hour, time.Now())
	if err != nil || !renewed || issuer.calls.Load() != 1 {
		t.Fatalf("leader should renew once: renewed=%v err=%v calls=%d", renewed, err, issuer.calls.Load())
	}

	// Untrusted peer (wrong MR_OWNER) or mismatched challenge is rejected before cert handoff.
	peerPriv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	badEv := makeEvidence(peerPriv, "rep-1", "mcp-ingress", "bad")
	badEv.ChallengeB = "chal-1"
	if _, err := leaderStore.SealCertForPeer(badEv, "chal-1", verifier, time.Now()); err == nil {
		t.Fatal("expected peer handoff rejection on wrong MR_OWNER")
	}
	goodEv := makeEvidence(peerPriv, "rep-1", "mcp-ingress", "aa")
	goodEv.ChallengeB = "chal-wrong"
	if _, err := leaderStore.SealCertForPeer(goodEv, "chal-expected", verifier, time.Now()); err == nil {
		t.Fatal("expected peer handoff rejection on challenge mismatch")
	}

	// Attested peer receives shared RAM TLS cert+key with identical epoch.
	goodEv.ChallengeB = "chal-expected"
	pkt, err := leaderStore.SealCertForPeer(goodEv, "chal-expected", verifier, time.Now())
	if err != nil {
		t.Fatalf("seal cert for peer failed: %v", err)
	}

	// Malformed nonce length must return an error without panicking.
	badNoncePkt := pkt
	badNoncePkt.Nonce = base64.RawURLEncoding.EncodeToString([]byte("short"))
	if err := standbyStore.InstallCertFromPeer(badNoncePkt, peerPriv); err == nil {
		t.Fatal("expected error on short nonce")
	}

	if err := standbyStore.InstallCertFromPeer(pkt, peerPriv); err != nil {
		t.Fatalf("install cert from peer failed: %v", err)
	}
	hasCert, epoch := standbyStore.Status()
	if !hasCert || epoch != 1 {
		t.Fatalf("unexpected standby cert status: hasCert=%v epoch=%d", hasCert, epoch)
	}

	// Zeroize wipes cert and refuses serving.
	standbyStore.Zeroize()
	if _, err := standbyStore.GetCertificate(&tls.ClientHelloInfo{}); err == nil {
		t.Fatal("expected GetCertificate error after Zeroize")
	}
}

func TestIngressMCPAttestedTunnelAndSecurityBoundaries(t *testing.T) {
	issuer := &stubIssuer{}
	store := NewVolatileCertStore()
	if _, err := store.RenewIfLeader(stubElector{leader: true}, issuer, time.Hour, time.Now()); err != nil {
		t.Fatal(err)
	}
	ingressPriv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	workerPriv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	verifier := stubVerifier{expectedMrOwner: "aa"}

	const rawToken = "mcp_tok_valid_1234567890abcdef"
	sum := sha256.Sum256([]byte(rawToken))
	tokenHash := hex.EncodeToString(sum[:])

	const badToken = "mcp_tok_tampered_1234567890abcdef"
	badSum := sha256.Sum256([]byte(badToken))
	badTokenHash := hex.EncodeToString(badSum[:])

	const wrongSessToken = "mcp_tok_wrongsess_1234567890abcdef"
	wrongSessSum := sha256.Sum256([]byte(wrongSessToken))
	wrongSessTokenHash := hex.EncodeToString(wrongSessSum[:])

	workerEv := makeEvidence(workerPriv, "sess-mcp-1", "worker", "aa")
	tamperedEv := makeEvidence(workerPriv, "sess-mcp-2", "worker", "aa")
	tamperedEv.Quote = "tampered"
	wrongSessEv := makeEvidence(workerPriv, "sess-other", "worker", "aa")

	var mu sync.Mutex
	seenSalts := make(map[string]bool)
	seenNonces := make(map[string]bool)
	var workerSawPayload atomic.Int32
	ingressEv := makeEvidence(ingressPriv, "sess-mcp-1", "mcp-ingress", "aa")
	ingressQuoteSum := sha256.Sum256([]byte(ingressEv.Quote))
	ingressQuoteHash := hex.EncodeToString(ingressQuoteSum[:])
	workerQuoteSum := sha256.Sum256([]byte(workerEv.Quote))
	workerQuoteHash := hex.EncodeToString(workerQuoteSum[:])

	router := stubRouter{
		routes: map[string]WorkerRoute{
			tokenHash: {
				SessionID: "sess-mcp-1",
				Evidence:  workerEv,
				RoundTrip: func(reqFrame TunnelFrame) (TunnelFrame, error) {
					mu.Lock()
					if seenSalts[reqFrame.Salt] || seenNonces[reqFrame.Nonce] {
						mu.Unlock()
						return TunnelFrame{}, errors.New("reused salt or nonce across requests")
					}
					seenSalts[reqFrame.Salt] = true
					seenNonces[reqFrame.Nonce] = true
					mu.Unlock()

					wt, err := AcceptAttestedTunnel("sess-mcp-1", workerPriv, workerQuoteHash, ingressEv, "mcp-ingress", verifier, reqFrame.Salt, time.Now())
					if err != nil {
						return TunnelFrame{}, err
					}
					defer wt.Zeroize()
					pt, err := wt.Open(reqFrame)
					if err != nil {
						return TunnelFrame{}, err
					}
					if bytes.Contains(pt, []byte("CANARY_MCP_PROMPT")) {
						workerSawPayload.Add(1)
					}
					// Replay attempt inside worker must fail!
					if _, err := wt.Open(reqFrame); err == nil {
						return TunnelFrame{}, errors.New("replay should fail")
					}
					return wt.Seal([]byte(`{"result":"private-ok"}`))
				},
			},
			badTokenHash: {
				SessionID: "sess-mcp-2",
				Evidence:  tamperedEv,
				RoundTrip: func(_ TunnelFrame) (TunnelFrame, error) {
					t.Fatal("RoundTrip must never be called when worker attestation fails")
					return TunnelFrame{}, nil
				},
			},
			wrongSessTokenHash: {
				SessionID: "sess-mcp-3",
				Evidence:  wrongSessEv,
				RoundTrip: func(_ TunnelFrame) (TunnelFrame, error) {
					t.Fatal("RoundTrip must never be called when peer evidence sessionId mismatches")
					return TunnelFrame{}, nil
				},
			},
		},
	}

	// Empty LocalQuoteHashHex must be rejected at server construction.
	if _, err := NewIngressServer(ServerConfig{
		Role:        "leader",
		CertStore:   store,
		Verifier:    verifier,
		TokenRouter: router,
		LocalKey:    ingressPriv,
	}); err == nil {
		t.Fatal("expected error when LocalQuoteHashHex is empty")
	}

	srv, err := NewIngressServer(ServerConfig{
		Role:              "leader",
		CertStore:         store,
		Verifier:          verifier,
		TokenRouter:       router,
		LocalKey:          ingressPriv,
		LocalQuoteHashHex: ingressQuoteHash,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Close()

	ts := httptest.NewUnstartedServer(srv.Handler())
	ts.TLS = srv.TLSConfig()
	ts.StartTLS()
	defer ts.Close()

	peerTS := httptest.NewUnstartedServer(srv.PeerHandler())
	peerTS.TLS = srv.TLSConfig()
	peerTS.StartTLS()
	defer peerTS.Close()

	client := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13},
		},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	// 1. OAuth interactive consent redirects to private.briand.app.
	authResp, err := client.Get(ts.URL + "/oauth/authorize?client_id=claude")
	if err != nil {
		t.Fatal(err)
	}
	_ = authResp.Body.Close()
	if authResp.StatusCode != http.StatusFound || !strings.HasPrefix(authResp.Header.Get("Location"), "https://private.briand.app/oauth/authorize?") {
		t.Fatalf("unexpected oauth redirect: %d %q", authResp.StatusCode, authResp.Header.Get("Location"))
	}

	// 2. Peer handoff routes MUST NOT exist on the public mux.
	for _, path := range []string{"/internal/peer/challenge", "/internal/peer/cert"} {
		respPub, err := client.Post(ts.URL+path, "application/json", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		_ = respPub.Body.Close()
		if respPub.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 on public %s, got %d", path, respPub.StatusCode)
		}
	}

	// 3. Internal peer handoff requires fresh single-use challenge (rejects missing & replay).
	chalResp, err := client.Post(peerTS.URL+"/internal/peer/challenge", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var chalBody struct {
		ChallengeB string `json:"challengeB"`
	}
	if err := json.NewDecoder(chalResp.Body).Decode(&chalBody); err != nil {
		t.Fatal(err)
	}
	_ = chalResp.Body.Close()
	if chalBody.ChallengeB == "" {
		t.Fatal("expected non-empty peer challenge")
	}

	peerPriv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	peerEv := makeEvidence(peerPriv, "rep-2", "mcp-ingress", "aa")
	peerEv.ChallengeB = chalBody.ChallengeB
	reqBody, _ := json.Marshal(map[string]any{"challengeB": chalBody.ChallengeB, "evidence": peerEv})

	certResp1, err := client.Post(peerTS.URL+"/internal/peer/cert", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	_ = certResp1.Body.Close()
	if certResp1.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on first peer cert handoff, got %d", certResp1.StatusCode)
	}
	// Replay of consumed challenge must fail with 403.
	certResp2, err := client.Post(peerTS.URL+"/internal/peer/cert", "application/json", bytes.NewReader(reqBody))
	if err != nil {
		t.Fatal(err)
	}
	_ = certResp2.Body.Close()
	if certResp2.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 on replayed peer challenge, got %d", certResp2.StatusCode)
	}

	// 4. Missing/invalid token rejected with 401.
	req401, _ := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(`{}`))
	resp401, err := client.Do(req401)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp401.Body.Close()
	if resp401.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp401.StatusCode)
	}

	// 5. Tampered worker attestation and sessionId mismatch both fail closed (zero payload sent).
	for _, tok := range []string{badToken, wrongSessToken} {
		reqBad, _ := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(`{"secret":"MUST_NOT_SEND"}`))
		reqBad.Header.Set("Authorization", "Bearer "+tok)
		respBad, err := client.Do(reqBad)
		if err != nil {
			t.Fatal(err)
		}
		_ = respBad.Body.Close()
		if respBad.StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 on rejected attestation, got %d", respBad.StatusCode)
		}
	}

	// 6. Two consecutive valid /mcp requests in the SAME session use distinct salts & nonces (zero reuse).
	for i := 0; i < 2; i++ {
		reqOK, _ := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(`{"prompt":"CANARY_MCP_PROMPT"}`))
		reqOK.Header.Set("Authorization", "Bearer "+rawToken)
		respOK, err := client.Do(reqOK)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(respOK.Body)
		_ = respOK.Body.Close()
		if respOK.StatusCode != http.StatusOK || string(body) != `{"result":"private-ok"}` {
			t.Fatalf("req %d unexpected mcp ok response: status=%d body=%q", i, respOK.StatusCode, string(body))
		}
		if respOK.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("expected Cache-Control: no-store, got %q", respOK.Header.Get("Cache-Control"))
		}
	}
	if workerSawPayload.Load() != 2 || len(seenSalts) != 2 || len(seenNonces) != 2 {
		t.Fatalf("expected 2 distinct salts & nonces, got saw=%d salts=%d nonces=%d", workerSawPayload.Load(), len(seenSalts), len(seenNonces))
	}
}
