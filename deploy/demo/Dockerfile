# The hosted, read-only demo uses only Node's built-in modules.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS node
FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
RUN apk upgrade --no-cache && apk add --no-cache libstdc++
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/LICENSE /usr/local/share/licenses/node/LICENSE
WORKDIR /demo
COPY gateway.mjs public.js ./
RUN node --check gateway.mjs && node --check public.js
USER 1000:1000
EXPOSE 8080
CMD ["node", "/demo/gateway.mjs"]
