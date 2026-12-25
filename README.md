# Tomato Live

Backend for the India AI Open Hackathon. It uses Node.js 24, Express, strict TypeScript, PostgreSQL with Drizzle, and Redis. The API and worker run as separate processes from the same image.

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

## Authentication and evaluation

| Endpoint                        | Behavior                                                                |
| ------------------------------- | ----------------------------------------------------------------------- |
| `POST /api/auth/register`       | Creates a customer from `email` and `password`                          |
| `POST /api/auth/login`          | Signs in with `email` and `password`                                    |
| `POST /api/auth/refresh`        | Exchanges a `refresh_token` for a new access and refresh token          |
| `POST /api/auth/logout`         | Revokes the caller's `refresh_token` with bearer authentication         |
| `GET /api/restaurants/:id/menu` | Customers and admins can read menus, and restaurants can read their own |
| `POST /api/eval/actors`         | Creates evaluator actors when `ENABLE_EVAL=true`                        |

Register, login, and refresh return `user`, `token`, and `refresh_token`. Send the access token as `Authorization: Bearer <token>`. Access tokens expire in 15 minutes. Refresh sessions last seven days from login or registration. Rotation invalidates the previous refresh token and preserves the original session expiry. After logout, an issued access token remains valid until it expires.

Set both `ADMIN_EMAIL` and `ADMIN_PASSWORD` for the migration process to seed the admin account. Run migrations before exposing public registration. Re-running the seed preserves the existing admin password. The seed fails if the configured email belongs to another role. Use a deployment-specific `JWT_SECRET` in production. The Compose default secret is for local development.

On the evaluation deployment, enable `ENABLE_EVAL=true`. The endpoint accepts the brief's exact request and returns only the three actor arrays with their required fields. It creates a discoverable menu item for each restaurant and stores the supplied coordinates as the restaurant location and the rider's initial coordinates. Live rider location ingestion is added in Phase 5. Evaluator actors authenticate with their issued JWTs.

```json
{
  "riders": 100,
  "restaurants": 2,
  "customers": 200,
  "near": { "lat": 12.97, "lng": 77.59 },
  "rider_capacity": 2
}
```

To run the live auth integration tests, start a stack with eval enabled and an admin seeded. Set `AUTH_TEST_URL`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` in the test process, then run `npm test -- tests/auth.integration.test.ts`. CI runs these checks against a fresh Compose stack.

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

GitHub Actions checks formatting, types, tests, and the build, then starts the container stack and verifies readiness and authentication. The evaluation submission requires a public repository created after the brief unlock and an always-on HTTPS deployment.
