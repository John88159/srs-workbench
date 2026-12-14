FROM node:22-alpine

WORKDIR /app

# 零外部依赖，只需要 Node 内置模块
COPY package.json ./
COPY server ./server
COPY public ./public

# Hugging Face Spaces 要求监听 7860；Render / 其他平台会覆盖 PORT
ENV PORT=7860
ENV NODE_ENV=production

EXPOSE 7860

CMD ["node", "server/index.mjs"]