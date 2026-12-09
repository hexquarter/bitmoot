# strfry + the BitMoot write-policy plugin. Binds to 127.0.0.1 only —
# exposure is the Cloudflare proxy's job (origin IP stays hidden).
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    git g++ make libssl-dev zlib1g-dev liblmdb-dev libflatbuffers-dev \
    libsecp256k1-dev libzstd-dev perl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
# Pinned to a release tag: strfry master's golpe submodule changed its build
# flow. 1.1.3 is the current stable release (make setup-golpe, per its docs).
RUN git clone --recursive --branch 1.1.3 https://github.com/hoytech/strfry /tmp/strfry \
 && cd /tmp/strfry && make setup-golpe && make -j$(nproc) \
 && cp strfry /usr/local/bin/strfry

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends nodejs \
    liblmdb0 libflatbuffers2 libssl3 libzstd1 \
 && (for p in libsecp256k1-1 libsecp256k1-0 libsecp256k1-6; do \
      apt-get install -y --no-install-recommends $p 2>/dev/null && break; \
    done) \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/strfry /usr/local/bin/strfry
RUN mkdir -p /opt/strfry/policy /var/lib/strfry/strfry-db
COPY policy/allowlist-policy.cjs /opt/strfry/policy/allowlist-policy.cjs
WORKDIR /opt/strfry
EXPOSE 7777
CMD ["strfry", "--config", "/etc/strfry/strfry.conf", "relay"]