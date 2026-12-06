FROM node:26-alpine
WORKDIR /app
COPY package.json ./
COPY server.js llm.js shelfLink.js safety.js mcpUrl.js cimd.js flow.js runObs.js runObservability.js mockChat.js ./
COPY public ./public
EXPOSE 6884
USER node
CMD ["node", "server.js"]
