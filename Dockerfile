# syntax=docker/dockerfile:1
FROM node:24-slim

ENV NODE_ENV=production \
    DABBOT_CONFIG=/config/config.json \
    DABBOT_STORAGE_DIR=/data

WORKDIR /app

# The bot runs TypeScript directly through tsx, so there is no build step:
# install the workspace (tsx lives in devDependencies) and copy the sources.
COPY package.json package-lock.json ./
COPY apps/bot/package.json apps/bot/
COPY packages/core/package.json packages/core/
COPY packages/commands/package.json packages/commands/
COPY packages/testkit/package.json packages/testkit/
COPY packages/adapter-discord/package.json packages/adapter-discord/
COPY packages/adapter-telegram/package.json packages/adapter-telegram/
COPY packages/adapter-irc/package.json packages/adapter-irc/
COPY packages/adapter-slack/package.json packages/adapter-slack/
COPY modules/calc/package.json modules/calc/
COPY modules/manage/package.json modules/manage/
COPY modules/onconnect/package.json modules/onconnect/
COPY modules/sed/package.json modules/sed/
COPY modules/streamnotify/package.json modules/streamnotify/
COPY modules/webapi/package.json modules/webapi/
RUN npm ci --include=dev && npm cache clean --force

COPY tsconfig.json ./
COPY apps ./apps
COPY packages ./packages
COPY modules ./modules

# /data holds grants, custom commands and cached rates: mount a volume there.
# Default config: every secret comes from environment variables. Mount your own
# file over /config/config.json to change endpoints or modules.
COPY config.docker.json /config/config.json
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data

# Only used when the webapi module is enabled (set its port to 8080).
EXPOSE 8080

# Run node directly (not via npm) so SIGTERM reaches the bot for a clean shutdown.
CMD ["node", "--import", "tsx", "apps/bot/src/index.ts"]
