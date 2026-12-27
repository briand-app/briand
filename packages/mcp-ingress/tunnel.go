package mcpingress

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"sync"
	"time"
)

const TunnelSaltBytes = 32

// TunnelFrame carries encrypted transient MCP traffic between the mcp-ingress VM
// and a single-tenant user TDX worker VM with a unique per-tunnel salt, monotonic
// sequence numbers, and direction tags.
type TunnelFrame struct {
	Version    int    `json:"version"`
	SessionID  string `json:"sessionId"`
	Salt       string `json:"salt"`      // base64url 32-byte per-request/tunnel CSPRNG salt
	Direction  string `json:"direction"` // "I->W" or "W->I"
	Seq        uint64 `json:"seq"`
	Nonce      string `json:"nonce"`
	Ciphertext string `json:"ciphertext"`
}

// AttestedTunnel maintains mutually authenticated directional AES-256-GCM keys in RAM only.
type AttestedTunnel struct {
	mu          sync.Mutex
	sessionID   string
	quoteHash   string
	saltB64     string
	sendDir     string
	recvDir     string
	sendAEAD    cipher.AEAD
	recvAEAD    cipher.AEAD
	sendIVBase  [12]byte
	recvIVBase  [12]byte
	sendSeq     uint64
	recvSeq     uint64
	zeroized    bool
	sendKeyCopy []byte
	recvKeyCopy []byte
}

func validateQuoteHashHex(value, label string) error {
	if len(value) != 64 {
		return fmt.Errorf("%s must be 64 hex characters", label)
	}
	if _, err := hex.DecodeString(value); err != nil {
		return fmt.Errorf("invalid %s hex", label)
	}
	return nil
}

// OpenAttestedTunnel opens a fresh initiator-side mutually attested tunnel with a newly
// generated 32-byte CSPRNG salt so two `/mcp` requests in the same session never reuse
// an AES-256-GCM `(key, seq=0)` nonce.
func OpenAttestedTunnel(
	sessionID string,
	localPriv *ecdh.PrivateKey,
	localQuoteHashHex string,
	peerEvidence AttestationEvidence,
	expectedPeerRole string,
	verifier AttestationVerifier,
	isIngress bool,
	now time.Time,
) (*AttestedTunnel, error) {
	if !isIngress {
		return nil, errors.New("responder must call AcceptAttestedTunnel with request frame salt")
	}
	salt := make([]byte, TunnelSaltBytes)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, err
	}
	defer clearBytes(salt)
	return openAttestedTunnelWithSalt(
		sessionID,
		localPriv,
		localQuoteHashHex,
		peerEvidence,
		expectedPeerRole,
		verifier,
		true,
		salt,
		now,
	)
}

// AcceptAttestedTunnel opens a responder-side mutually attested tunnel bound to the
// initiator's per-request 32-byte CSPRNG salt carried in the incoming `TunnelFrame`.
func AcceptAttestedTunnel(
	sessionID string,
	localPriv *ecdh.PrivateKey,
	localQuoteHashHex string,
	peerEvidence AttestationEvidence,
	expectedPeerRole string,
	verifier AttestationVerifier,
	frameSaltB64 string,
	now time.Time,
) (*AttestedTunnel, error) {
	salt, err := base64.RawURLEncoding.DecodeString(frameSaltB64)
	if err != nil || len(salt) != TunnelSaltBytes {
		return nil, errors.New("invalid tunnel salt")
	}
	defer clearBytes(salt)
	return openAttestedTunnelWithSalt(
		sessionID,
		localPriv,
		localQuoteHashHex,
		peerEvidence,
		expectedPeerRole,
		verifier,
		false,
		salt,
		now,
	)
}

func openAttestedTunnelWithSalt(
	sessionID string,
	localPriv *ecdh.PrivateKey,
	localQuoteHashHex string,
	peerEvidence AttestationEvidence,
	expectedPeerRole string,
	verifier AttestationVerifier,
	isIngress bool,
	salt []byte,
	now time.Time,
) (*AttestedTunnel, error) {
	if sessionID == "" {
		return nil, errors.New("tunnel sessionId is required")
	}
	if len(salt) != TunnelSaltBytes {
		return nil, errors.New("tunnel salt must be 32 bytes")
	}
	if err := validateQuoteHashHex(localQuoteHashHex, "localQuoteHashHex"); err != nil {
		return nil, err
	}
	if peerEvidence.SessionID != sessionID {
		return nil, errors.New("peer attestation sessionId mismatch")
	}
	peerQuoteHashHex, err := verifier.Verify(peerEvidence, expectedPeerRole, now)
	if err != nil {
		return nil, fmt.Errorf("peer attestation rejected: %w", err)
	}
	peerRaw, err := base64.RawURLEncoding.DecodeString(peerEvidence.PublicKeyX25519)
	if err != nil || len(peerRaw) != 32 {
		return nil, errors.New("invalid peer X25519 public key")
	}
	peerPub, err := ecdh.X25519().NewPublicKey(peerRaw)
	if err != nil {
		return nil, err
	}
	shared, err := localPriv.ECDH(peerPub)
	if err != nil {
		return nil, err
	}
	defer clearBytes(shared)

	var ingressQuoteHash, workerQuoteHash string
	if isIngress {
		ingressQuoteHash = localQuoteHashHex
		workerQuoteHash = peerQuoteHashHex
	} else {
		ingressQuoteHash = peerQuoteHashHex
		workerQuoteHash = localQuoteHashHex
	}
	if err := validateQuoteHashHex(ingressQuoteHash, "ingressQuoteHash"); err != nil {
		return nil, err
	}
	if err := validateQuoteHashHex(workerQuoteHash, "workerQuoteHash"); err != nil {
		return nil, err
	}
	saltHex := hex.EncodeToString(salt)
	combinedHash := sha256.Sum256([]byte("briand-mcp-mutual-v1|" + ingressQuoteHash + "|" + workerQuoteHash + "|" + sessionID + "|" + saltHex))
	quoteHashHex := hex.EncodeToString(combinedHash[:])
	saltInput := combinedHash[:]
	i2wRaw, err := hkdf.Key(sha256.New, shared, saltInput, "briand-mcp-tunnel-i2w-v1", 44)
	if err != nil {
		return nil, err
	}
	defer clearBytes(i2wRaw)
	w2iRaw, err := hkdf.Key(sha256.New, shared, saltInput, "briand-mcp-tunnel-w2i-v1", 44)
	if err != nil {
		return nil, err
	}
	defer clearBytes(w2iRaw)

	i2wBlock, err := aes.NewCipher(i2wRaw[:32])
	if err != nil {
		return nil, err
	}
	i2wAEAD, err := cipher.NewGCM(i2wBlock)
	if err != nil {
		return nil, err
	}
	w2iBlock, err := aes.NewCipher(w2iRaw[:32])
	if err != nil {
		return nil, err
	}
	w2iAEAD, err := cipher.NewGCM(w2iBlock)
	if err != nil {
		return nil, err
	}

	t := &AttestedTunnel{
		sessionID: sessionID,
		quoteHash: quoteHashHex,
		saltB64:   base64.RawURLEncoding.EncodeToString(salt),
	}
	if isIngress {
		t.sendDir = "I->W"
		t.recvDir = "W->I"
		t.sendAEAD = i2wAEAD
		t.recvAEAD = w2iAEAD
		copy(t.sendIVBase[:], i2wRaw[32:44])
		copy(t.recvIVBase[:], w2iRaw[32:44])
		t.sendKeyCopy = append([]byte(nil), i2wRaw[:32]...)
		t.recvKeyCopy = append([]byte(nil), w2iRaw[:32]...)
	} else {
		t.sendDir = "W->I"
		t.recvDir = "I->W"
		t.sendAEAD = w2iAEAD
		t.recvAEAD = i2wAEAD
		copy(t.sendIVBase[:], w2iRaw[32:44])
		copy(t.recvIVBase[:], i2wRaw[32:44])
		t.sendKeyCopy = append([]byte(nil), w2iRaw[:32]...)
		t.recvKeyCopy = append([]byte(nil), i2wRaw[:32]...)
	}
	return t, nil
}

func (t *AttestedTunnel) Salt() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.saltB64
}

func deriveTunnelNonce(base [12]byte, seq uint64) [12]byte {
	var out [12]byte
	copy(out[:], base[:])
	var seqBuf [8]byte
	binary.BigEndian.PutUint64(seqBuf[:], seq)
	for i := 0; i < 8; i++ {
		out[4+i] ^= seqBuf[i]
	}
	return out
}

func tunnelAAD(sessionID, quoteHash, saltB64, dir string, seq uint64) []byte {
	return []byte(fmt.Sprintf("briand-mcp-tunnel-v1|%s|%s|%s|%s|%d", sessionID, quoteHash, saltB64, dir, seq))
}

func (t *AttestedTunnel) Seal(plaintext []byte) (TunnelFrame, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.zeroized {
		return TunnelFrame{}, errors.New("tunnel is zeroized")
	}
	seq := t.sendSeq
	nonce := deriveTunnelNonce(t.sendIVBase, seq)
	aad := tunnelAAD(t.sessionID, t.quoteHash, t.saltB64, t.sendDir, seq)
	ct := t.sendAEAD.Seal(nil, nonce[:], plaintext, aad)
	t.sendSeq++
	return TunnelFrame{
		Version:    1,
		SessionID:  t.sessionID,
		Salt:       t.saltB64,
		Direction:  t.sendDir,
		Seq:        seq,
		Nonce:      base64.RawURLEncoding.EncodeToString(nonce[:]),
		Ciphertext: base64.RawURLEncoding.EncodeToString(ct),
	}, nil
}

func (t *AttestedTunnel) Open(frame TunnelFrame) ([]byte, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.zeroized {
		return nil, errors.New("tunnel is zeroized")
	}
	if frame.Version != 1 ||
		frame.SessionID != t.sessionID ||
		subtle.ConstantTimeCompare([]byte(frame.Salt), []byte(t.saltB64)) != 1 ||
		frame.Direction != t.recvDir ||
		frame.Seq != t.recvSeq {
		return nil, errors.New("tunnel frame failed version, salt, direction, session, or sequence check")
	}
	expectedNonce := deriveTunnelNonce(t.recvIVBase, frame.Seq)
	gotNonce, err := base64.RawURLEncoding.DecodeString(frame.Nonce)
	if err != nil || len(gotNonce) != 12 || subtle.ConstantTimeCompare(gotNonce, expectedNonce[:]) != 1 {
		return nil, errors.New("tunnel frame nonce mismatch")
	}
	ct, err := base64.RawURLEncoding.DecodeString(frame.Ciphertext)
	if err != nil || len(ct) < t.recvAEAD.Overhead() {
		return nil, errors.New("invalid tunnel ciphertext encoding")
	}
	aad := tunnelAAD(t.sessionID, t.quoteHash, t.saltB64, t.recvDir, frame.Seq)
	pt, err := t.recvAEAD.Open(nil, gotNonce, ct, aad)
	if err != nil {
		return nil, errors.New("tunnel frame authentication failed")
	}
	t.recvSeq++
	return pt, nil
}

func (t *AttestedTunnel) Zeroize() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.zeroized = true
	clearBytes(t.sendIVBase[:])
	clearBytes(t.recvIVBase[:])
	clearBytes(t.sendKeyCopy)
	clearBytes(t.recvKeyCopy)
	t.sendAEAD = nil
	t.recvAEAD = nil
}
