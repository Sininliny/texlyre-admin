# Adapted from TeXlyre/texlyre-infrastructure at 0dac77b9176b9e3f47a969a103b8866c8e1700c9.
# See deploy/frontend/LICENSE.
FROM node:24.13.1-alpine AS builder

RUN apk add --no-cache jq

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . ./

RUN npm run build:local \
    && test -f /app/dist/userdata.local.json \
    && jq -e 'type == "object" and .version != null and (.settings | type == "object") and (.properties | type == "object")' \
    /app/dist/userdata.local.json

FROM nginx:1.28.0-alpine

RUN apk add --no-cache jq gettext

COPY --from=builder /app/dist /usr/share/nginx/html
COPY deploy/frontend/userdata.overrides/ /etc/texlyre/overrides/
COPY deploy/frontend/docker-entrypoint.d/10-userdata.sh /docker-entrypoint.d/10-userdata.sh

RUN chmod +x /docker-entrypoint.d/10-userdata.sh

RUN sed -i \
    '/application\/javascript/a\    application/javascript                   mjs;' \
    /etc/nginx/mime.types

EXPOSE 80
