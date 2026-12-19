# syntax=docker/dockerfile:1.19
FROM node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203 AS node-base

FROM node-base AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --no-audit --no-fund

FROM scratch AS source
COPY --exclude=*.test.js --exclude=tests . /app/

FROM dependencies AS app
ARG CRM_BUILD_REVISION
ARG CRM_ARCHIVE_SHA256
LABEL org.opencontainers.image.revision="${CRM_BUILD_REVISION}" \
      com.followleadz.crm.git-archive-sha256="${CRM_ARCHIVE_SHA256}"
COPY --from=source /app/ ./
ENV DATA_DIR=/var/lib/follow-leadz
RUN install -d -m 0700 -o node -g node "$DATA_DIR" \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
USER node
CMD ["node", "src/server.js"]

FROM app AS test
COPY tests/unit/ ./tests/unit/
COPY tests/db/ ./tests/db/
COPY tests/fixtures/private-storage-fixture.js tests/fixtures/legacy-calendar-fixture.js tests/fixtures/legacy-task-provenance-fixture.js tests/fixtures/legacy-meeting-fixture.js ./tests/fixtures/
COPY tests/fixtures/legacy-company-profile-fixture.js tests/fixtures/legacy-oauth-fixture.js ./tests/fixtures/
COPY tests/fixtures/legacy-email-fixture.js tests/fixtures/legacy-workflow-fixture.js tests/fixtures/legacy-ai-action-history-fixture.js ./tests/fixtures/
COPY tests/fixtures/postgres-webauthn-browser-seed.mjs tests/fixtures/crm-retrato.json tests/fixtures/crm-retrato-legado.json tests/fixtures/auth-retrato.json tests/fixtures/services-retrato.json tests/fixtures/workflow-retrato.json tests/fixtures/rotas-retrato.json ./tests/fixtures/
COPY tests/smoke/postgres-context-check.mjs tests/smoke/postgres-attachment-check.mjs tests/smoke/postgres-transport-check.mjs tests/smoke/rotas.mjs ./tests/smoke/
CMD ["node", "--test"]

FROM node-base AS browser-tools
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium openssl python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/crm-browser \
    && /opt/crm-browser/bin/pip install --no-cache-dir playwright==1.62.0

FROM browser-tools AS test-browser
WORKDIR /app
ENV XDG_CONFIG_HOME=/tmp/crm-browser-config XDG_CACHE_HOME=/tmp/crm-browser-cache
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils \
    && rm -rf /var/lib/apt/lists/*
COPY --from=dependencies /app/node_modules/ ./node_modules/
COPY --from=source /app/ ./
COPY tests/smoke/integration.py tests/smoke/mfa.py tests/smoke/team-invitations.py tests/smoke/smtp_fixture.py tests/smoke/ad_conversion_relay_fixture.py tests/smoke/oauth_validation_fixture.py tests/smoke/publication_validation_fixture.py ./tests/smoke/
COPY tests/fixtures/postgres-webauthn-browser-seed.mjs tests/fixtures/imap-fixture.mjs tests/fixtures/postgres-whatsapp-browser-port.mjs ./tests/fixtures/
COPY tests/smoke/postgres-imap-inbound-check.mjs tests/smoke/screens.py tests/smoke/screens-web.mjs ./tests/smoke/
COPY tests/smoke/operations-integration.py tests/smoke/brand-ads-upgrade.py tests/smoke/dashboard-pdf.py ./tests/smoke/
COPY tests/smoke/login-layout.py ./tests/smoke/
COPY tests/smoke/campaign-journey.py tests/smoke/lead-center-journey.py tests/smoke/ux-journeys.py ./tests/smoke/
COPY tests/fixtures/screens-api.json ./tests/fixtures/
USER node
CMD ["/opt/crm-browser/bin/python", "/app/tests/smoke/integration.py"]

FROM postgres:18-bookworm@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35 AS postgres-backup-test
RUN apt-get update \
    && apt-get install -y --no-install-recommends pgbackrest=2.60.1-1.pgdg12+1 \
    && rm -rf /var/lib/apt/lists/*

FROM app AS preview
