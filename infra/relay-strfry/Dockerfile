# strfry + the BitMoot write-policy plugin. Binds to 127.0.0.1 only —
# exposure is the Cloudflare tunnel/proxy's job (origin IP stays hidden).
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    g++ make libevent-dev libsecp256k1-dev liblmdb-dev perl zlib1g-dev git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN git clone https://github.com/hoytech/strfry /tmp/strfry \
 && cd /tmp/strfry && make setup && make -j$(nproc) \
 && cp strfry /usr/local/bin/strfry

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/local/bin/strfry /usr/local/bin/strfry
RUN mkdir -p /opt/strfry/policy /var/lib/strfry
COPY infra/relay-strfry/policy/allowlist-policy.cjs /opt/strfry/policy/allowlist-policy.cjs
WORKDIR /opt/strfry
EXPOSE 7777
CMD ["strfry", "relay", "/etc/strfry/strfry.conf"]
