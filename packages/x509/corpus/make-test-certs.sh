#!/usr/bin/env bash
# Builds the stage-3 certificate corpus: a private CA plus four leaves, each
# carrying EXACTLY ONE defect, so a rejection can only mean the thing under test.
#
#   ./make-test-certs.sh /tmp/yozz-certs
#
# Why this exists rather than badssl.com: badssl negotiates TLS 1.2, so a
# TLS 1.3-only client never reaches certificate validation there and every
# endpoint "fails closed" for the wrong reason. See ARCHITECTURE.md, stage 3.
#
# Pair it with a TLS 1.3 server and a client that trusts ca.crt and nothing else:
#   openssl s_server -quiet -tls1_3 -accept 44331 -cert valid.crt -key valid.key
set -euo pipefail

OUT="${1:?usage: make-test-certs.sh <output-dir>}"
mkdir -p "$OUT"
cd "$OUT"

# subtls requires digitalSignature in the SIGNING certificate's keyUsage —
# stricter than RFC 5280 asks of a CA, though real public CAs carry it. Without
# it every leaf is rejected for the CA's shape, which looks like a validation
# bug in whatever you are testing.
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 3650 \
  -subj "/CN=YOZZ Spike Test CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -addext "keyUsage=critical,keyCertSign,cRLSign,digitalSignature" 2>/dev/null

EXT='subjectAltName=DNS:%s\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n'

leaf() {
  local name=$1 san=$2
  shift 2
  openssl req -newkey rsa:2048 -nodes -keyout "$name.key" -out "$name.csr" \
    -subj "/CN=$san" 2>/dev/null
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key \
    -set_serial "0x$(openssl rand -hex 8)" \
    -extfile <(printf "$EXT" "$san") -out "$name.crt" "$@" 2>/dev/null
  rm -f "$name.csr"
}

leaf valid     localhost          -days 365
leaf expired   localhost          -not_before 20200101000000Z -not_after 20210101000000Z
leaf wronghost not-localhost.test -days 365

# Same extensions as `valid`, so the ONLY thing wrong with it is that no trusted
# root vouches for it. Anything else and it fails for a reason we are not testing.
openssl req -x509 -newkey rsa:2048 -nodes -keyout selfsigned.key -out selfsigned.crt \
  -days 365 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth" 2>/dev/null

echo "corpus in $OUT:"
for n in valid expired wronghost selfsigned; do
  printf '  %-11s ' "$n"
  openssl x509 -in "$n.crt" -noout -subject -dates 2>/dev/null | tr '\n' ' '
  echo
done
echo
echo "expected: valid ACCEPTS, the other three REJECT — and the positive control"
echo "is the point, since a client that rejects everything passes without it."
