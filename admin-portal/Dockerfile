FROM node:24.22.3-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --chown=node:node --chmod=0444 accounts.mjs forgejo.mjs projects.mjs server.mjs store.mjs views.mjs websocket.mjs portal.css portal.js ./
RUN install -d -m 0700 -o node -g node /data && touch /data/.volume && chown node:node /data/.volume
USER node
CMD ["node", "server.mjs"]
