// Pairing key agreement (X25519 + HKDF-SHA256) and AES-128-GCM (spec §6.3).
// Must match gateway/easyiot/radio/crypto.py and frame.py byte for byte.
#pragma once
#include <stddef.h>
#include <stdint.h>

namespace crypto {
// Generate an ephemeral X25519 key pair, keep the private part internally.
bool genKeypair(uint8_t pub[32]);
// Derive node_key = HKDF(X25519(priv, peer), salt = node_mac || bridge_mac, info, 16 bytes).
bool deriveKey(const uint8_t peerPub[32], const uint8_t nodeMac[6], const uint8_t bridgeMac[6],
               uint8_t keyOut[16]);
void wipeKeypair();

void nonce(uint32_t epoch, uint32_t seq, uint8_t dir, uint8_t out[12]);
// ciphertext is written to `out` (same length as pt), tag to `tag`.
bool seal(const uint8_t key[16], const uint8_t nonce[12], const uint8_t* aad, size_t aadLen,
          const uint8_t* pt, size_t len, uint8_t* out, uint8_t tag[16]);
bool open(const uint8_t key[16], const uint8_t nonce[12], const uint8_t* aad, size_t aadLen,
          const uint8_t* ct, size_t len, const uint8_t tag[16], uint8_t* out);

uint32_t crc32(const uint8_t* data, size_t len);  // zlib-compatible
}  // namespace crypto
