# openconnect slot: microsocks runs as the main process (SOCKS5 on :1080),
# MulVCM execs openconnect into this container and answers its prompts.
FROM docker.io/onixldlc/microsocks:latest
RUN apk add --no-cache openconnect vpnc tini iproute2 bind-tools curl
ENTRYPOINT ["/sbin/tini", "--", "/bin/microsocks"]
CMD ["-p", "1080"]
