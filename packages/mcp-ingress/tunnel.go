package mcpingress

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"
)

// TunnelFrame carries encrypted transient MCP traffic between the mcp-ingress VM
// and a single-tenant user TDX worker VM with monotonic sequence numbers and direction tags.
type TunnelFrame struct {
	Version    int    `json:"version"`
	SessionID  string `json:"sessionId"`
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

// OpenAttestedTunnel verifies the remote peer's TDX attestation evidence before deriving
// directional X25519 + HKDF-SHA256 + AES-256-GCM session keys bound to BOTH peers' quote hashes.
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
	if sessionID == "" {
		return nil, errors.New("tunnel sessionId is required")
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
	if _, err := hex.DecodeString(workerQuoteHash); err != nil {
		return nil, errors.New("invalid worker quote hash hex")
	}
	if ingressQuoteHash != "" {
		if _, err := hex.DecodeString(ingressQuoteHash); err != nil {
			return nil, errors.New("invalid ingress quote hash hex")
		}
	}
	combinedHash := sha256.Sum256([]byte("briand-mcp-mutual-v1|" + ingressQuoteHash + "|" + workerQuoteHash + "|" + sessionID))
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

func tunnelAAD(sessionID, quoteHash, dir string, seq uint64) []byte {
	return []byte(fmt.Sprintf("briand-mcp-tunnel-v1|%s|%s|%s|%d", sessionID, quoteHash, dir, seq))
}

func (t *AttestedTunnel) Seal(plaintext []byte) (TunnelFrame, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.zeroized {
		return TunnelFrame{}, errors.New("tunnel is zeroized")
	}
	seq := t.sendSeq
	t.sendSeq++
	nonce := deriveTunnelNonce(t.sendIVBase, seq)
	aad := tunnelAAD(t.sessionID, t.quoteHash, t.sendDir, seq)
	ct := t.sendAEAD.Seal(nil, nonce[:], plaintext, aad)
	return TunnelFrame{
		Version:    1,
		SessionID:  t.sessionID,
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
	if frame.Version != 1 || frame.SessionID != t.sessionID || frame.Direction != t.recvDir || frame.Seq != t.recvSeq {
		return nil, errors.New("tunnel frame failed version, direction, session, or sequence check")
	}
	expectedNonce := deriveTunnelNonce(t.recvIVBase, frame.Seq)
	gotNonce, err := base64.RawURLEncoding.DecodeString(frame.Nonce)
	if err != nil || len(gotNonce) != 12 || string(gotNonce) != string(expectedNonce[:]) {
		return nil, errors.New("tunnel frame nonce mismatch")
	}
	ct, err := base64.RawURLEncoding.DecodeString(frame.Ciphertext)
	if err != nil {
		return nil, errors.New("invalid tunnel ciphertext encoding")
	}
	aad := tunnelAAD(t.sessionID, t.quoteHash, t.recvDir, frame.Seq)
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
