# Build stage
FROM node:26.13.0 as build
WORKDIR /src
ARG CURRENT_IMAGE_TAG
ARG GITHUB_SHA
ARG GH_PACKAGES_ORG_TOKEN
ARG SENTRY_AUTH_TOKEN
ENV IMAGE_TAG=${CURRENT_IMAGE_TAG}
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# Node 25+ no longer bundles Corepack. Pin the bootstrap tool for reproducible builds.
RUN npm install --global corepack@0.36.0 && corepack enable

COPY . ./

RUN yarn install --immutable

RUN yarn run web:build:prod
RUN node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON web/precompressAssets.ts /src/web/.webpack

# Release stage
FROM caddy:2.5.2-alpine
WORKDIR /src
COPY --from=build /src/web/.webpack ./
COPY --from=build /src/web/Caddyfile ./

EXPOSE 8080

CMD ["caddy", "run"]
