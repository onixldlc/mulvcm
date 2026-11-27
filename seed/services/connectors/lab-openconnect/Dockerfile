# openconnect slot: microsocks runs as the main process (SOCKS5 on :1080),
# MulVCM execs openconnect into this container and answers its prompts.
#
# microsocks binary from onixldlc/microsocks, on a newer Alpine: openconnect on
# Alpine 3.18 (that image's base) does not start ("Error relocating
# /usr/lib/libpskc.so.0: xmlSecCryptoAppKeyLoad: symbol not found").
FROM docker.io/onixldlc/microsocks:latest AS microsocks

FROM docker.io/library/alpine:3.21
RUN apk add --no-cache openconnect vpnc
RUN apk add --no-cache tini iproute2 bind-tools curl
COPY --from=microsocks /bin/microsocks /bin/microsocks
ENTRYPOINT ["/sbin/tini", "--", "/bin/microsocks"]
CMD ["-p", "1080"]
