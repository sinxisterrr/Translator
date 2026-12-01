FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && install -d -o node -g node /app/data
COPY src ./src
USER node
CMD ["npm", "start"]
