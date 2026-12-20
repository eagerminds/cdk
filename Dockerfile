# Entorno de desarrollo de @eager-minds/cdk: solo hace falta Node.js. El repositorio no se copia en la
# imagen: compose.yaml lo monta, así que los comandos trabajan sobre los ficheros de la máquina. La CI
# usa las imágenes de eagerminds/ci-cd, con el Node del .tool-versions.
FROM node:26.13.1-bookworm-slim
ENV NPM_CONFIG_UPDATE_NOTIFIER=false NPM_CONFIG_FUND=false NPM_CONFIG_AUDIT=false
