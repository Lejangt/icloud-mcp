# The OS keyring is not available inside the container. Provide the iCloud
# app-specific password with an environment variable, a file under
# /run/secrets, or a secret manager at run time. Nothing secret is baked into
# the image, and the settings file is mounted, not copied.

FROM node:25-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS build
WORKDIR /app
COPY package.json package-lock.json ./
# No dependency install scripts, same as CI and the release build.
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build

FROM node:25-slim@sha256:81db02c4b671288a03915da9534dbd54f96d0e7c24d80ccc54f5b36b2e684370 AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json LICENSE README.md config.schema.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts \
  && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
