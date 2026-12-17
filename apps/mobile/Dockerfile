# Local verification only. checks/docker.sh prepares a minimal, offline build context.
FROM oven/bun:1.3.11@sha256:0733e50325078969732ebe3b15ce4c4be5082f18c4ac1a0f0ca4839c2e4e42a7
ENV CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 HOME=/tmp
COPY --chmod=0755 node /usr/local/bin/node
COPY --chown=1000:1000 contracts/ui.ts /opt/neo/contracts/ui.ts
WORKDIR /opt/neo/apps/mobile
COPY --chown=1000:1000 apps/mobile/ ./
USER 1000:1000
ENTRYPOINT []
CMD ["sh", "-ec", "node --test checks/*.check.mts && node node_modules/jest/bin/jest.js --runInBand && node node_modules/typescript/bin/tsc --noEmit && node node_modules/expo/bin/cli export --platform ios --platform android --max-workers 2 --output-dir /tmp/mobile-dist"]
