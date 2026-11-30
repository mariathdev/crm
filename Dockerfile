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
RUN install -d -m 0700 -o node -g node "$DATA_DIR"
USER node
CMD ["node", "server.js"]

FROM app AS test
COPY *.test.js ./
COPY tests/*.test.js ./tests/
COPY tests/private-storage-fixture.js tests/legacy-calendar-fixture.js tests/legacy-task-provenance-fixture.js tests/legacy-meeting-fixture.js ./tests/
COPY tests/legacy-company-profile-fixture.js ./tests/
COPY tests/legacy-oauth-fixture.js ./tests/
COPY tests/legacy-email-fixture.js tests/legacy-workflow-fixture.js ./tests/
COPY tests/legacy-ai-action-history-fixture.js ./tests/
COPY tests/postgres-context-check.mjs tests/postgres-attachment-check.mjs ./tests/
COPY tests/postgres-transport-check.mjs tests/postgres-webauthn-browser-seed.mjs ./tests/
CMD ["node", "--test"]

FROM node-base AS browser-tools
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium openssl python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/crm-browser \
    && /opt/crm-browser/bin/pip install --no-cache-dir playwright==1.62.0

FROM browser-tools AS test-browser
WORKDIR /app
COPY --from=dependencies /app/node_modules/ ./node_modules/
COPY --from=source /app/ ./
COPY tests/crm-16-integration-smoke.py tests/crm-mfa-smoke.py tests/team-invitations-smoke.py tests/smtp_fixture.py tests/ad_conversion_relay_fixture.py tests/oauth_validation_fixture.py tests/publication_validation_fixture.py ./tests/
COPY tests/postgres-webauthn-browser-seed.mjs tests/postgres-imap-inbound-check.mjs tests/imap-fixture.mjs tests/postgres-whatsapp-browser-port.mjs ./tests/
USER node
CMD ["/opt/crm-browser/bin/python", "/app/tests/crm-16-integration-smoke.py"]

FROM postgres:18-bookworm@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35 AS postgres-backup-test
RUN apt-get update \
    && apt-get install -y --no-install-recommends pgbackrest=2.60.1-1.pgdg12+1 \
    && rm -rf /var/lib/apt/lists/*

FROM app AS preview
