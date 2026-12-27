FROM node:22-alpine
WORKDIR /app
COPY server.js API.md ./
COPY public ./public
RUN mkdir -p /app/data && chown node /app/data
ENV HTTP_PORT=8080
EXPOSE 8080 9100-9103
USER node
CMD ["node", "server.js"]
