# Open Brain — Cloud Run image (Deno)
#
# Build: docker build -t open-brain ./server
# Run:   docker run -p 8080:8080 \
#          -e DATABASE_URL=... -e GEMINI_API_KEY=... -e MCP_ACCESS_KEY=... \
#          open-brain

FROM denoland/deno:2.1.4

WORKDIR /app

COPY deno.json index.ts ./

# Pre-cache dependencies so cold start is fast.
RUN deno cache index.ts

# Cloud Run sends SIGTERM on shutdown; Deno handles it correctly by default.
EXPOSE 8080

# --allow-all is fine here: the container is sandboxed by Cloud Run / k8s; Deno's
# fine-grained perms don't add meaningful defense in depth in this context. We
# need filesystem read for /cloudsql/<conn>/.s.PGSQL.5432 (the Cloud SQL Auth
# Proxy unix socket) plus net + env, and listing every flag is brittle.
CMD ["deno", "run", "--allow-all", "index.ts"]
