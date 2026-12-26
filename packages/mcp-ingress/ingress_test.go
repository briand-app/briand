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
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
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

	// Untrusted peer (wrong MR_OWNER) is rejected before cert handoff.
	peerPriv, _ := ecdh.X25519().GenerateKey(rand.Reader)
	if _, err := leaderStore.SealCertForPeer(makeEvidence(peerPriv, "rep-1", "mcp-ingress", "bad"), verifier, time.Now()); err == nil {
		t.Fatal("expected peer handoff rejection on wrong MR_OWNER")
	}

	// Attested peer receives shared RAM TLS cert+key with identical epoch.
	pkt, err := leaderStore.SealCertForPeer(makeEvidence(peerPriv, "rep-1", "mcp-ingress", "aa"), verifier, time.Now())
	if err != nil {
		t.Fatalf("seal cert for peer failed: %v", err)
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

	workerEv := makeEvidence(workerPriv, "sess-mcp-1", "worker", "aa")
	tamperedEv := makeEvidence(workerPriv, "sess-mcp-2", "worker", "aa")
	tamperedEv.Quote = "tampered"

	var workerSawPayload atomic.Bool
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
					// Worker verifies ingress quote & opens frame cleanly.
					wt, err := OpenAttestedTunnel("sess-mcp-1", workerPriv, workerQuoteHash, ingressEv, "mcp-ingress", verifier, false, time.Now())
					if err != nil {
						return TunnelFrame{}, err
					}
					defer wt.Zeroize()
					pt, err := wt.Open(reqFrame)
					if err != nil {
						return TunnelFrame{}, err
					}
					if bytes.Contains(pt, []byte("CANARY_MCP_PROMPT")) {
						workerSawPayload.Store(true)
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
		},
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

	// 2. Missing/invalid token rejected with 401.
	req401, _ := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(`{}`))
	resp401, err := client.Do(req401)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp401.Body.Close()
	if resp401.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp401.StatusCode)
	}

	// 3. Tampered worker attestation fails closed (zero payload sent).
	reqBad, _ := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(`{"secret":"MUST_NOT_SEND"}`))
	reqBad.Header.Set("Authorization", "Bearer "+badToken)
	respBad, err := client.Do(reqBad)
	if err != nil {
		t.Fatal(err)
	}
	_ = respBad.Body.Close()
	if respBad.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502 on tampered attestation, got %d", respBad.StatusCode)
	}

	// 4. Valid token completes end-to-end attested TLS 1.3 MCP round-trip with no-store.
	reqOK, _ := http.NewRequest(http.MethodPost, ts.URL+"/mcp", strings.NewReader(`{"prompt":"CANARY_MCP_PROMPT"}`))
	reqOK.Header.Set("Authorization", "Bearer "+rawToken)
	respOK, err := client.Do(reqOK)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(respOK.Body)
	_ = respOK.Body.Close()
	if respOK.StatusCode != http.StatusOK || !workerSawPayload.Load() || string(body) != `{"result":"private-ok"}` {
		t.Fatalf("unexpected mcp ok response: status=%d saw=%v body=%q", respOK.StatusCode, workerSawPayload.Load(), string(body))
	}
	if respOK.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", respOK.Header.Get("Cache-Control"))
	}
}
