# The demo server's orchestrator (ADR-0048, README.md). Built from the repository's root, because
# it serves the fake identity provider of Scoolio's e2e suite (the scoolio submodule) to every
# sandbox. Node runs the TypeScript as it is; docker and compose start and remove the sandboxes.
FROM node:24-alpine
RUN apk add --no-cache docker-cli docker-cli-compose
WORKDIR /app
COPY scoolio/e2e/fake-auth0/fake-auth0.ts scoolio/e2e/fake-auth0/tokens.ts scoolio/e2e/fake-auth0/
COPY sandbox/compose.yml sandbox/
COPY orchestrator/package.json orchestrator/
COPY orchestrator/landing orchestrator/landing
COPY orchestrator/seed orchestrator/seed
COPY orchestrator/api.ts orchestrator/config.ts orchestrator/docker.ts orchestrator/gateway.ts \
     orchestrator/main.ts orchestrator/pool.ts orchestrator/seed.ts orchestrator/
WORKDIR /app/orchestrator
# Root, because it talks to the Docker socket, which is root on the host anyway (README, risks).
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --retries=5 --start-period=30s \
  CMD wget -q -O /dev/null --header "Host: ${LANDING_HOST}" http://127.0.0.1:8080/health || exit 1
ENTRYPOINT ["node", "main.ts"]
