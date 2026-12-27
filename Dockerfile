FROM node:24-alpine
WORKDIR /app
COPY package.json server.js ./
ENV PORT=3000 HOST=0.0.0.0 DB_PATH=/app/data/arabaconquista.db
VOLUME ["/app/data"]
EXPOSE 3000
CMD ["node", "server.js"]
