FROM mcr.microsoft.com/playwright:v1.64.1-jammy

WORKDIR /app
ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY browser-service/package.json ./package.json
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund

COPY browser-service/computer.js ./computer.js

EXPOSE 3000
CMD ["node", "/app/computer.js"]
