# The OS keyring is not available inside the container. Provide the iCloud
# app-specific password with an environment variable, a file under
# /run/secrets, or a secret manager at run time. Nothing secret is baked into
# the image, and the settings file is mounted, not copied.

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No dependency install scripts, same as CI and the release build.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json LICENSE README.md config.schema.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
  && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
