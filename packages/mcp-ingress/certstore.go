package mcpingress

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"
)

// AttestationEvidence represents peer/worker TDX attestation presented before
// transferring volatile TLS keys or opening an MCP tunnel.
type AttestationEvidence struct {
	Quote             string `json:"quote"`
	MrOwner           string `json:"mrOwner"`
	MrTd              string `json:"mrTd"`
	PublicKeyX25519   string `json:"pkW"`
	SessionID         string `json:"sessionId"`
	Role              string `json:"role"`
	ChallengeB        string `json:"challengeB,omitempty"`
	GuestTimeSeconds  int64  `json:"guestTimeSeconds"`
	ImageBuildSeconds int64  `json:"imageBuildTimeSeconds"`
}

// AttestationVerifier verifies a TDX quote & role before releasing secrets or forwarding traffic.
type AttestationVerifier interface {
	Verify(evidence AttestationEvidence, expectedRole string, now time.Time) (quoteHashHex string, err error)
}

// CertMaterial holds one volatile RAM-only TLS certificate + private key PEM pair.
// Neither field is ever written to disk.
type CertMaterial struct {
	CertPEM   []byte    `json:"certPem"`
	KeyPEM    []byte    `json:"keyPem"`
	Epoch     uint64    `json:"epoch"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// CertIssuer abstracts ACME DNS-01 issuance so only the elected leader renews certificates.
type CertIssuer interface {
	Issue(epoch uint64) (CertMaterial, error)
}

// LeaderElector ensures only one of the 2 MCP front-door replicas runs ACME renewal.
type LeaderElector interface {
	IsLeader() bool
}

// EncryptedCertPacket transfers the shared volatile RAM TLS cert+key from leader to replica
// over X25519 + HKDF-SHA256 + AES-256-GCM bound to the replica's verified TDX quote.
type EncryptedCertPacket struct {
	Version     int    `json:"version"`
	QuoteHash   string `json:"quoteHash"`
	ChallengeB  string `json:"challengeB"`
	SenderPK    string `json:"senderPk"`
	RecipientPK string `json:"recipientPk"`
	Nonce       string `json:"nonce"`
	Ciphertext  string `json:"ciphertext"`
}

// VolatileCertStore holds the single shared TLS cert+key strictly in RAM.
type VolatileCertStore struct {
	mu       sync.RWMutex
	material CertMaterial
	parsed   *tls.Certificate
	hasCert  bool
	zeroized bool
}

func NewVolatileCertStore() *VolatileCertStore {
	return &VolatileCertStore{}
}

func (s *VolatileCertStore) Set(material CertMaterial) error {
	parsed, err := tls.X509KeyPair(material.CertPEM, material.KeyPEM)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.zeroized {
		return errors.New("cert store has been zeroized")
	}
	// Wipe previous private key bytes immediately before replacing.
	clearBytes(s.material.KeyPEM)
	s.material = CertMaterial{
		CertPEM:   append([]byte(nil), material.CertPEM...),
		KeyPEM:    append([]byte(nil), material.KeyPEM...),
		Epoch:     material.Epoch,
		ExpiresAt: material.ExpiresAt,
	}
	s.parsed = &parsed
	s.hasCert = true
	return nil
}

func (s *VolatileCertStore) GetCertificate(_ *tls.ClientHelloInfo) (*tls.Certificate, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.hasCert || s.parsed == nil || s.zeroized {
		return nil, errors.New("no volatile TLS certificate loaded")
	}
	return s.parsed, nil
}

func (s *VolatileCertStore) Snapshot() (CertMaterial, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if !s.hasCert || s.zeroized {
		return CertMaterial{}, false
	}
	return CertMaterial{
		CertPEM:   append([]byte(nil), s.material.CertPEM...),
		KeyPEM:    append([]byte(nil), s.material.KeyPEM...),
		Epoch:     s.material.Epoch,
		ExpiresAt: s.material.ExpiresAt,
	}, true
}

func (s *VolatileCertStore) Status() (hasCert bool, epoch uint64) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.hasCert && !s.zeroized, s.material.Epoch
}

// Zeroize overwrites all volatile TLS private key bytes in RAM.
func (s *VolatileCertStore) Zeroize() {
	s.mu.Lock()
	defer s.mu.Unlock()
	clearBytes(s.material.KeyPEM)
	clearBytes(s.material.CertPEM)
	s.material = CertMaterial{}
	s.parsed = nil
	s.hasCert = false
	s.zeroized = true
}

// RenewIfLeader runs ACME issuance strictly on the elected leader replica.
func (s *VolatileCertStore) RenewIfLeader(elector LeaderElector, issuer CertIssuer, renewBefore time.Duration, now time.Time) (bool, error) {
	if !elector.IsLeader() {
		return false, nil
	}
	s.mu.RLock()
	need := !s.hasCert || s.material.ExpiresAt.Sub(now) <= renewBefore
	nextEpoch := s.material.Epoch + 1
	s.mu.RUnlock()
	if !need {
		return false, nil
	}
	mat, err := issuer.Issue(nextEpoch)
	if err != nil {
		return false, err
	}
	if err := s.Set(mat); err != nil {
		clearBytes(mat.KeyPEM)
		return false, err
	}
	clearBytes(mat.KeyPEM)
	return true, nil
}

// SealCertForPeer encrypts the live RAM TLS cert+key to a verified standby mcp-ingress replica,
// bound to a fresh single-use leader-issued challenge.
func (s *VolatileCertStore) SealCertForPeer(
	peerEvidence AttestationEvidence,
	expectedChallenge string,
	verifier AttestationVerifier,
	now time.Time,
) (EncryptedCertPacket, error) {
	if expectedChallenge == "" {
		return EncryptedCertPacket{}, errors.New("peer handoff challenge is required")
	}
	if peerEvidence.ChallengeB != expectedChallenge {
		return EncryptedCertPacket{}, errors.New("peer evidence challenge mismatch")
	}
	quoteHashHex, err := verifier.Verify(peerEvidence, "mcp-ingress", now)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	mat, ok := s.Snapshot()
	if !ok {
		return EncryptedCertPacket{}, errors.New("no TLS certificate available for handoff")
	}
	defer clearBytes(mat.KeyPEM)

	peerRaw, err := base64.RawURLEncoding.DecodeString(peerEvidence.PublicKeyX25519)
	if err != nil || len(peerRaw) != 32 {
		return EncryptedCertPacket{}, errors.New("invalid peer X25519 public key")
	}
	curve := ecdh.X25519()
	peerPub, err := curve.NewPublicKey(peerRaw)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	ephPriv, err := curve.GenerateKey(rand.Reader)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	shared, err := ephPriv.ECDH(peerPub)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	defer clearBytes(shared)

	salt, err := hex.DecodeString(quoteHashHex)
	if err != nil {
		return EncryptedCertPacket{}, errors.New("invalid quote hash hex")
	}
	key, err := hkdf.Key(sha256.New, shared, salt, "briand-mcp-cert-handoff-v1", 32)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	defer clearBytes(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	nonce := make([]byte, aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return EncryptedCertPacket{}, err
	}
	senderPK := base64.RawURLEncoding.EncodeToString(ephPriv.PublicKey().Bytes())
	aad := []byte("briand-mcp-cert-handoff-v1|" + quoteHashHex + "|" + expectedChallenge + "|" + senderPK + "|" + peerEvidence.PublicKeyX25519)
	plaintext, err := json.Marshal(mat)
	if err != nil {
		return EncryptedCertPacket{}, err
	}
	defer clearBytes(plaintext)

	ct := aead.Seal(nil, nonce, plaintext, aad)
	return EncryptedCertPacket{
		Version:     1,
		QuoteHash:   quoteHashHex,
		ChallengeB:  expectedChallenge,
		SenderPK:    senderPK,
		RecipientPK: peerEvidence.PublicKeyX25519,
		Nonce:       base64.RawURLEncoding.EncodeToString(nonce),
		Ciphertext:  base64.RawURLEncoding.EncodeToString(ct),
	}, nil
}

// InstallCertFromPeer decrypts and installs the shared volatile RAM TLS cert+key on a standby replica.
func (s *VolatileCertStore) InstallCertFromPeer(packet EncryptedCertPacket, priv *ecdh.PrivateKey) error {
	if packet.Version != 1 {
		return errors.New("unsupported cert handoff packet version")
	}
	if packet.ChallengeB == "" {
		return errors.New("cert handoff packet missing challenge")
	}
	localPK := base64.RawURLEncoding.EncodeToString(priv.PublicKey().Bytes())
	if packet.RecipientPK != localPK {
		return errors.New("cert handoff recipient key mismatch")
	}
	senderRaw, err := base64.RawURLEncoding.DecodeString(packet.SenderPK)
	if err != nil || len(senderRaw) != 32 {
		return errors.New("invalid sender X25519 public key")
	}
	senderPub, err := ecdh.X25519().NewPublicKey(senderRaw)
	if err != nil {
		return err
	}
	shared, err := priv.ECDH(senderPub)
	if err != nil {
		return err
	}
	defer clearBytes(shared)

	salt, err := hex.DecodeString(packet.QuoteHash)
	if err != nil {
		return errors.New("invalid quote hash hex")
	}
	key, err := hkdf.Key(sha256.New, shared, salt, "briand-mcp-cert-handoff-v1", 32)
	if err != nil {
		return err
	}
	defer clearBytes(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return err
	}
	nonce, err := base64.RawURLEncoding.DecodeString(packet.Nonce)
	if err != nil || len(nonce) != aead.NonceSize() {
		return errors.New("invalid cert handoff nonce length")
	}
	ct, err := base64.RawURLEncoding.DecodeString(packet.Ciphertext)
	if err != nil || len(ct) < aead.Overhead() {
		return errors.New("invalid cert handoff ciphertext")
	}
	aad := []byte("briand-mcp-cert-handoff-v1|" + packet.QuoteHash + "|" + packet.ChallengeB + "|" + packet.SenderPK + "|" + packet.RecipientPK)
	plaintext, err := aead.Open(nil, nonce, ct, aad)
	if err != nil {
		return errors.New("cert handoff authentication failed")
	}
	defer clearBytes(plaintext)

	var mat CertMaterial
	if err := json.Unmarshal(plaintext, &mat); err != nil {
		return err
	}
	defer clearBytes(mat.KeyPEM)
	return s.Set(mat)
}

func clearBytes(b []byte) {
	for i := range b {
		b[i] = 0
	}
}
