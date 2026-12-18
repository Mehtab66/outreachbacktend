# ============================================================
#  Dockerfile for the BACKEND (server)
#  A Dockerfile is a recipe. Each line is one step.
#  Docker runs the steps top to bottom and saves each step as a "layer".
# ============================================================

# 1) Start from a ready-made box that already has Node.js 26 LTS installed.
#    "alpine" = a very small Linux, so the image stays small.
FROM node:26-alpine

# 2) Make a folder /app inside the box and work from there (like "cd /app").
WORKDIR /app

# 3) Tell Node we are in production mode.
ENV NODE_ENV=production

# 4) Copy ONLY the package files first, then install packages.
#    Why first? Docker remembers (caches) each step. If you change your code
#    but not package.json, Docker skips the slow "npm ci" next time.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# 5) Now copy the rest of the code (src/, migrations/ ...).
#    Files listed in .dockerignore (node_modules, .env ...) are NOT copied.
COPY . .

# 6) Don't run as the all-powerful "root" user. Safer.
USER node

# 7) The app listens on port 4000 (just documentation for humans/tools).
EXPOSE 4000

# 8) Docker checks every 30s if the app is alive by calling /health.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://localhost:4000/health || exit 1

# 9) The command that runs when the box starts.
CMD ["node", "src/index.js"]
