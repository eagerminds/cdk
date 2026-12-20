# Development environment of @eager-minds/cdk: only Node.js is needed. The repository is not copied
# into the image: compose.yaml mounts it, so the commands work on the machine's files. CI uses the
# eagerminds/ci-cd images, with the Node of .tool-versions.
FROM node:26.13.1-bookworm-slim
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
