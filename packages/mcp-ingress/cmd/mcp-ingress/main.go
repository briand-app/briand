package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	mcpingress "briand.app/mcp-ingress"
)

type failClosedVerifier struct{}

func (failClosedVerifier) Verify(_ mcpingress.AttestationEvidence, _ string, _ time.Time) (string, error) {
	return "", errors.New("production TDX verifier backend must be wired in the measured UKI")
}

type failClosedRouter struct{}

func (failClosedRouter) Resolve(_ string) (mcpingress.WorkerRoute, error) {
	return mcpingress.WorkerRoute{}, errors.New("token router backend not configured")
}

func main() {
	role := os.Getenv("BRIAND_INGRESS_ROLE")
	if role != "leader" && role != "standby" {
		role = "standby"
	}
	addr := os.Getenv("BRIAND_INGRESS_ADDR")
	if addr == "" {
		addr = ":8443"
	}
	peerAddr := os.Getenv("BRIAND_INGRESS_PEER_ADDR")
	if peerAddr == "" {
		peerAddr = "127.0.0.1:8444"
	}
	localQuoteHashHex := os.Getenv("BRIAND_LOCAL_QUOTE_HASH")
	if localQuoteHashHex == "" {
		log.Fatal("BRIAND_LOCAL_QUOTE_HASH (64 lowercase hex) is required")
	}
	priv, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		log.Fatalf("ephemeral key generation failed: %v", err)
	}
	store := mcpingress.NewVolatileCertStore()
	srv, err := mcpingress.NewIngressServer(mcpingress.ServerConfig{
		Role:              role,
		CertStore:         store,
		Verifier:          failClosedVerifier{},
		TokenRouter:       failClosedRouter{},
		LocalKey:          priv,
		LocalQuoteHashHex: localQuoteHashHex,
	})
	if err != nil {
		log.Fatalf("server init failed: %v", err)
	}
	httpSrv := &http.Server{
		Addr:              addr,
		Handler:           srv.Handler(),
		TLSConfig:         srv.TLSConfig(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	peerSrv := &http.Server{
		Addr:              peerAddr,
		Handler:           srv.PeerHandler(),
		TLSConfig:         srv.TLSConfig(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		srv.Close()
		_ = httpSrv.Close()
		_ = peerSrv.Close()
	}()
	go func() {
		log.Printf("briand mcp-ingress peer listener starting role=%s addr=%s", role, peerAddr)
		if err := peerSrv.ListenAndServeTLS("", ""); err != nil && !errors.Is(err, http.ErrServerClosed) {
			srv.Close()
			log.Fatalf("peer server exited: %v", err)
		}
	}()
	log.Printf("briand mcp-ingress starting role=%s addr=%s", role, addr)
	if err := httpSrv.ListenAndServeTLS("", ""); err != nil && !errors.Is(err, http.ErrServerClosed) {
		srv.Close()
		log.Fatalf("server exited: %v", err)
	}
}
