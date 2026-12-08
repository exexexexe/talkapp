# talkapp server image (built on the Pi by deploy.sh)
FROM node:24.21.0-alpine
WORKDIR /app
ENV PORT=8787 DATA_DIR=/app/data NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY index.js db.js ./
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/api/health || exit 1
CMD ["node", "index.js"]
