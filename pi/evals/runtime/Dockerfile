FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS runtime

WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install --global "pnpm@$(node -p 'require("./package.json").devEngines.packageManager.version')"
COPY pi/evals/runtime ./pi/evals/runtime
RUN pnpm --filter @clanker-stuff/pi-evals-runtime deploy \
    --prod --legacy --frozen-lockfile --ignore-scripts /out

FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git ripgrep \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global --ignore-scripts \
    @openai/codex@0.166.0
COPY --from=runtime /out /opt/pi-evals
RUN chmod 755 /opt/pi-evals/codex-eval.mjs /opt/pi-evals/pi-eval-compact.mjs \
  && ln -s /opt/pi-evals/codex-eval.mjs /usr/local/bin/codex-eval \
  && ln -s /opt/pi-evals/pi-eval-compact.mjs /usr/local/bin/pi-eval-compact
ENV PATH="/opt/pi-evals/node_modules/.bin:${PATH}"
WORKDIR /app
