# The OS keyring is not available inside the container. Provide the iCloud
# app-specific password with an environment variable, a file under
# /run/secrets, or a secret manager at run time. Nothing secret is baked into
# the image, and the settings file is mounted, not copied.

FROM node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No dependency install scripts, same as CI and the release build.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM node:22-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json LICENSE README.md config.schema.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
  && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
