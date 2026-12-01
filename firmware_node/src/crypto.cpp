#include "crypto.h"

#include <esp_random.h>
#include <mbedtls/ecdh.h>
#include <mbedtls/ecp.h>
#include <mbedtls/gcm.h>
#include <mbedtls/hkdf.h>
#include <mbedtls/md.h>
#include <string.h>

#include "gen/protocol_gen.h"

namespace crypto {

static mbedtls_ecp_group grp;
static mbedtls_mpi d;
static bool haveKey = false;

static int rng(void*, unsigned char* buf, size_t len) {
  esp_fill_random(buf, len);
  return 0;
}

void wipeKeypair() {
  if (haveKey) {
    mbedtls_mpi_free(&d);
    mbedtls_ecp_group_free(&grp);
    haveKey = false;
  }
}

bool genKeypair(uint8_t pub[32]) {
  wipeKeypair();
  mbedtls_ecp_group_init(&grp);
  mbedtls_mpi_init(&d);
  mbedtls_ecp_point Q;
  mbedtls_ecp_point_init(&Q);
  bool ok = mbedtls_ecp_group_load(&grp, MBEDTLS_ECP_DP_CURVE25519) == 0 &&
            mbedtls_ecdh_gen_public(&grp, &d, &Q, rng, nullptr) == 0;
  size_t olen = 0;
  // Montgomery curves are written little-endian (RFC 7748), same as Python's raw encoding.
  ok = ok && mbedtls_ecp_point_write_binary(&grp, &Q, MBEDTLS_ECP_PF_UNCOMPRESSED, &olen, pub, 32) == 0 &&
       olen == 32;
  mbedtls_ecp_point_free(&Q);
  haveKey = ok;
  if (!ok) wipeKeypair();
  return ok;
}

bool deriveKey(const uint8_t peerPub[32], const uint8_t nodeMac[6], const uint8_t bridgeMac[6],
               uint8_t keyOut[16]) {
  if (!haveKey) return false;
  mbedtls_ecp_point Qp;
  mbedtls_mpi z;
  mbedtls_ecp_point_init(&Qp);
  mbedtls_mpi_init(&z);
  uint8_t shared[32];
  bool ok = mbedtls_ecp_point_read_binary(&grp, &Qp, peerPub, 32) == 0 &&
            mbedtls_ecdh_compute_shared(&grp, &z, &Qp, &d, rng, nullptr) == 0 &&
            mbedtls_mpi_write_binary_le(&z, shared, 32) == 0;
  if (ok) {
    uint8_t salt[12];
    memcpy(salt, nodeMac, 6);
    memcpy(salt + 6, bridgeMac, 6);
    const char* info = EIOT_HKDF_INFO;
    ok = mbedtls_hkdf(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), salt, sizeof(salt), shared,
                      sizeof(shared), (const unsigned char*)info, strlen(info), keyOut, 16) == 0;
  }
  memset(shared, 0, sizeof(shared));
  mbedtls_mpi_free(&z);
  mbedtls_ecp_point_free(&Qp);
  return ok;
}

void nonce(uint32_t epoch, uint32_t seq, uint8_t dir, uint8_t out[12]) {
  memcpy(out, &epoch, 4);  // little-endian CPU
  memcpy(out + 4, &seq, 4);
  out[8] = dir;
  out[9] = out[10] = out[11] = 0;
}

bool seal(const uint8_t key[16], const uint8_t n[12], const uint8_t* aad, size_t aadLen,
          const uint8_t* pt, size_t len, uint8_t* out, uint8_t tag[16]) {
  mbedtls_gcm_context ctx;
  mbedtls_gcm_init(&ctx);
  bool ok = mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, key, 128) == 0 &&
            mbedtls_gcm_crypt_and_tag(&ctx, MBEDTLS_GCM_ENCRYPT, len, n, 12, aad, aadLen, pt, out, 16,
                                      tag) == 0;
  mbedtls_gcm_free(&ctx);
  return ok;
}

bool open(const uint8_t key[16], const uint8_t n[12], const uint8_t* aad, size_t aadLen,
          const uint8_t* ct, size_t len, const uint8_t tag[16], uint8_t* out) {
  mbedtls_gcm_context ctx;
  mbedtls_gcm_init(&ctx);
  bool ok = mbedtls_gcm_setkey(&ctx, MBEDTLS_CIPHER_ID_AES, key, 128) == 0 &&
            mbedtls_gcm_auth_decrypt(&ctx, len, n, 12, aad, aadLen, tag, 16, ct, out) == 0;
  mbedtls_gcm_free(&ctx);
  return ok;
}

uint32_t crc32(const uint8_t* data, size_t len) {
  uint32_t crc = 0xFFFFFFFFu;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) crc = (crc >> 1) ^ (0xEDB88320u & (0u - (crc & 1u)));
  }
  return ~crc;
}

}  // namespace crypto
