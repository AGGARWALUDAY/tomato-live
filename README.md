# Tomato Live

Backend foundation for the India AI Open Hackathon. Phase 1 uses Node.js 24, Express, strict TypeScript, PostgreSQL with Drizzle, and Redis. The API and worker run as separate processes from the same image.

## Run locally

With Docker and the Compose plugin running, start the stack from the repository root.

```sh
docker compose up --build --detach --wait
curl -f http://127.0.0.1:3000/ready
```

Compose starts PostgreSQL and Redis, runs migrations, and launches the API and worker. Only the API is published to the host, on loopback by default. PostgreSQL data is stored in a named volume. Stop the stack with `docker compose down`.

| Endpoint            | What it checks                                              |
| ------------------- | ----------------------------------------------------------- |
| `GET /health`       | API process liveness                                        |
| `GET /ready`        | PostgreSQL, Redis, and a worker heartbeat within 20 seconds |
| `GET /docs/`        | Swagger UI                                                  |
| `GET /openapi.json` | OpenAPI 3.1 specification                                   |

The Phase 1 worker writes a heartbeat every five seconds. Dispatch job consumption begins in Phase 6.

## Develop with Node.js

Use Node.js 24 and point `.env` at accessible PostgreSQL and Redis instances. Copy `.env.example` to `.env` as a starting point.

```sh
npm ci
npm run db:migrate
npm run dev:api
```

In a second terminal run `npm run dev:worker`. Generate schema migrations with `npm run db:generate` and commit the generated SQL and metadata together.

```sh
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
```

## Deploy

Run the same image with `node dist/server.js` for the web process and `node dist/worker.js` for the background process. Run `node dist/migrate.js` once per release before starting the new processes. Supply `DATABASE_URL` and `REDIS_URL` through deployment secrets and keep both processes on always-on compute.

On a VPS with Compose, set `POSTGRES_PASSWORD` and the matching `COMPOSE_DATABASE_URL` before first boot. Keep PostgreSQL and Redis on the private container network. Place an HTTPS reverse proxy in front of the loopback API port. Use `/health` for API liveness and monitor `/ready` for dependency or worker failures. Disable response buffering on the tracking route when SSE is introduced.

GitHub Actions checks formatting, types, tests, and the build, then starts the container stack and verifies readiness. The evaluation submission requires a public repository created after the brief unlock and an always-on HTTPS deployment.
