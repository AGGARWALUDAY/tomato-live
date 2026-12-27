# Tomato Live

Backend for the India AI Open Hackathon. It uses Node.js 24, Express, strict TypeScript, PostgreSQL with Drizzle, and Redis. The API and worker run as separate processes from the same image.

## Live Azure deployment

The evaluation API and dispatch worker run on an Azure Ubuntu VM in Central India.

- **API base URL** `https://4.224.19.227`
- [Swagger API docs](https://4.224.19.227/docs/)
- [Readiness and worker heartbeat](https://4.224.19.227/ready) checks PostgreSQL, Redis, and a worker heartbeat within the last 20 seconds.

## Architecture

```mermaid
flowchart LR
    Customers["Customers and evaluator"] -->|HTTPS requests| API["Express API"]
    Riders -->|Location pings and offer acceptance| API
    API -->|SSE snapshots and updates| Customers
    API -->|Orders, assignments, jobs and outbox| PG[("PostgreSQL")]
    API <-->|GEO fixes, presence and Pub/Sub| Redis[("Redis")]
    Worker["Dispatch and outbox worker"] <-->|Claims, offers and heartbeat| PG
    Worker <-->|Nearest riders, presence and notifications| Redis
```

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

The worker writes a heartbeat every five seconds. In the implementation roadmap, early deployment is Phase 5, rider locations are Phase 6, and dispatch is Phase 7.

## Authentication and evaluation

| Endpoint                        | Behavior                                                                |
| ------------------------------- | ----------------------------------------------------------------------- |
| `POST /api/auth/register`       | Creates a customer from `email` and `password`                          |
| `POST /api/auth/login`          | Signs in with `email` and `password`                                    |
| `POST /api/auth/refresh`        | Exchanges a `refresh_token` for a new access and refresh token          |
| `POST /api/auth/logout`         | Revokes the caller's `refresh_token` with bearer authentication         |
| `GET /api/restaurants/:id/menu` | Customers and admins can read menus, and restaurants can read their own |
| `POST /api/eval/actors`         | Creates evaluator actors when `ENABLE_EVAL=true`                        |

Register, login, and refresh return `user`, `token`, and `refresh_token`. Send the access token as `Authorization: Bearer <token>`. Regular access tokens expire in 15 minutes. Tokens issued by the evaluator hook expire in 24 hours. Refresh sessions last seven days from login or registration. Rotation invalidates the previous refresh token and preserves the original session expiry. After logout, an issued access token remains valid until it expires.

Set both `ADMIN_EMAIL` and `ADMIN_PASSWORD` for the migration process to seed the admin account. Run migrations before exposing public registration. Re-running the seed preserves the existing admin password. The seed fails if the configured email belongs to another role. Use a deployment-specific `JWT_SECRET` in production. The Compose default secret is for local development.

On the evaluation deployment, enable `ENABLE_EVAL=true`. The endpoint accepts the brief's exact request and returns only the three actor arrays with their required fields. It creates a discoverable menu item for each restaurant and stores the supplied coordinates as the restaurant location and the rider's initial coordinates. For coordinates within the Redis GEO latitude range, riders start online at that location and need to ping to stay online. Evaluator actors authenticate with their issued JWTs.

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

## Test logins

| Role       | Email                | Password                |
| ---------- | -------------------- | ----------------------- |
| Customer   | `<customer-email>`   | `<customer-password>`   |
| Restaurant | `<restaurant-email>` | `<restaurant-password>` |
| Rider      | `<rider-email>`      | `<rider-password>`      |
| Admin      | `<admin-email>`      | `<admin-password>`      |

The evaluator hook returns bearer tokens for synthetic customers, restaurants, and riders.

## Feature status

| Feature                                                                | Status                                                |
| ---------------------------------------------------------------------- | ----------------------------------------------------- |
| Authentication, authorization, and evaluator actors                    | Implemented                                           |
| Idempotent order creation and order state machine                      | Implemented                                           |
| Rider location and offline detection                                   | Implemented                                           |
| Nearest-rider dispatch, offer expiry, and capacity checks              | Implemented                                           |
| Live SSE tracking and stop-aware ETA                                   | Implemented                                           |
| Signed mock payment webhook                                            | Implemented                                           |
| Grounded order support, keyword fallback, and ops delay classification | Implemented                                           |
| Gemini intent selection                                                | Implemented and tested with mocked provider responses |
| Dispatch integration tests and load simulator                          | Implemented                                           |
| Rate limiting, route-aware batching, and surge-aware assignment        | Not implemented                                       |

## AI usage log

- **Claude** — architecture review, code checks, `ARCHITECTURE.md` draft, and Gemini patch.
- **Codex** — patch application, pickup-question fallback and regression test, submission documentation, and verification.
- **Other tools** — `<tool and usage>`

## Orders

| Endpoint                      | Behavior                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------- |
| `POST /api/orders`            | Creates a `PLACED` order as a customer. Requires `Idempotency-Key`.                         |
| `GET /api/orders/:id`         | Returns the current order to the customer, the restaurant, the assigned rider, or an admin. |
| `POST /api/orders/:id/status` | Applies a permitted lifecycle transition. The request body contains `status`.               |

Use menu item IDs from `GET /api/restaurants/:id/menu`. The server calculates `total` in paise using the restaurant's menu prices and stores the unit prices on the order.

```json
{
  "restaurant_id": "11111111-1111-4111-8111-111111111111",
  "items": [
    { "menu_item_id": "22222222-2222-4222-8222-222222222222", "quantity": 2 }
  ],
  "delivery_location": { "lat": 12.97, "lng": 77.59 }
}
```

An idempotency key belongs to one customer. Repeating the same request returns the original `201` response and order ID, even after the order moves to a new status. Item order in the request is immaterial. Reusing the key with different order details returns `409`. Use `GET` for the latest order state.

When `ENABLE_EVAL=true`, a customer from the evaluator hook can omit `items` for an evaluator restaurant. The server adds one seeded menu item and calculates its total from the menu. Registered customers must supply at least one item.

| Transition                      | Authorization and prerequisites              |
| ------------------------------- | -------------------------------------------- |
| `PLACED → ACCEPTED`             | Owning restaurant after payment succeeds     |
| `ACCEPTED → READY`              | Owning restaurant                            |
| `READY → PICKED_UP → DELIVERED` | Actively assigned rider                      |
| `PLACED → CANCELLED`            | Owning customer, owning restaurant, or admin |
| `ACCEPTED → CANCELLED`          | Owning restaurant or admin                   |
| `READY → CANCELLED`             | Admin                                        |

A paid cancellation records `REFUND_PENDING`. Cancelling a ready order closes its active assignment and cancels pending or running dispatch jobs. Moving to `READY` commits the status, history, outbox event, and first dispatch job together.

The order integration suite sets payment and assignment fixtures directly in an isolated database. With a test stack running, set `ORDER_TEST_URL`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD` to run `npm test -- tests/orders.integration.test.ts`. If the test stack uses a custom Compose project name, set `ORDER_TEST_COMPOSE_PROJECT` as well.

## Payments

The mock provider sends uncompressed JSON to `POST /api/payments/webhook` with `Content-Type: application/json`.

```json
{
  "id": "evt_mock_001",
  "type": "payment.succeeded",
  "data": {
    "order_id": "11111111-1111-4111-8111-111111111111",
    "amount": 30000
  }
}
```

Set `X-Signature` to `t=<Unix seconds>,v1=<hex HMAC-SHA256>`. Compute the HMAC using `PAYMENT_WEBHOOK_SECRET` over the bytes of `<t>.<raw body>`, including any whitespace in the JSON. Timestamps more than 300 seconds in either direction are rejected. Set the evaluator's secret to `whsec_aiopen_r2_test`. The endpoint returns `503` when the secret is unset.

The amount must equal the order's `total` in paise. A verified payment lets the owning restaurant take the order from `PLACED` to `ACCEPTED`. An identical verified retry within the timestamp window returns `200 {"received":true}` without another payment. An altered payload with the same event ID or a new event ID for an already paid order returns `409`. Payment received after cancellation is recorded and marked `REFUND_PENDING` while the order stays cancelled.

To run the payment integration suite, start a test stack with evaluator access enabled, set `PAYMENT_TEST_URL` and the same `PAYMENT_WEBHOOK_SECRET` in your test process, and run `npm test -- tests/payments.integration.test.ts`.

## Rider locations

Send `POST /api/riders/:id/location` every five seconds using the rider's bearer token and a JSON body such as `{"lat":12.97,"lng":77.59}`. A rider can update only their own position. Valid latitude is between −85.05112878 and 85.05112878, and valid longitude is between −180 and 180. The response includes the accepted coordinates, `last_seen_at`, and a server-assigned `sequence`.

Redis stores the latest fix and presence timestamp along with the GEO index. A rider is excluded from searches at 60 seconds without a ping, and the worker removes stale entries in bounded batches. A new ping restores presence.

To run the location integration suite, start an isolated Compose stack with evaluator access enabled, set `LOCATION_TEST_URL` to its API URL, and run `npm test -- tests/locations.integration.test.ts`. Set `LOCATION_TEST_COMPOSE_PROJECT` if the stack uses a custom Compose project name.

## Dispatch

The worker polls PostgreSQL every 350 ms when idle. It claims a due job by locking its order with `FOR UPDATE SKIP LOCKED` and uses Redis GEO to find riders within 5 km of the restaurant, closest first. A rider needs a recent ping, an enabled account, and a free slot. Both live offers and active assignments count toward capacity. A busy rider lock is skipped, so another worker can try the next rider. An offer expires in 30 seconds. The worker then tries the next eligible rider. When it runs out of candidates, it starts a new round after five seconds.

- `GET /api/riders/:id/offers` returns `{"offers":[{"offer_id":"…","order_id":"…"}]}` for the authenticated rider.
- `POST /api/riders/:id/offers/:offerId/accept` takes no body and returns `offer_id`, `order_id`, and `assignment_id` on success. An expired or resolved offer returns `409`.
- Order JSON includes `dispatch_status` with `NOT_REQUESTED`, `SEARCHING`, `OFFERED`, `ASSIGNED`, `COMPLETED`, or `CANCELLED`. Accepting an offer leaves the order at `READY` until the rider picks it up.
- After 60 seconds without a rider ping, the worker releases a pre-pickup assignment and requeues the order. After pickup it keeps the assignment and records one alert. Admins can view recent alerts at `GET /api/ops/dispatch-alerts`.

### Transaction boundaries

The API commits `READY`, order history, the outbox event, and the dispatch job in one transaction. A worker claims a due job by locking its order with `FOR UPDATE SKIP LOCKED`. It locks the selected rider, rechecks capacity, and commits the offer and its next deadline together. A worker that exits mid-job releases its locks when PostgreSQL rolls back the transaction.

Acceptance locks the order, then the rider. It checks `clock_timestamp()` after taking both locks, then commits the offer acceptance, active assignment, and dispatch status together. A partial unique index protects the one-active-assignment rule. Pickup, cancellation, expiry, and offline reconciliation all use the same order lock to serialize competing changes.

To run the dispatch race suite, use an isolated Compose project with `ENABLE_EVAL=true`, seeded admin credentials, and `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`. Start it with `docker compose -p tomato-dispatch-test up --build --detach --wait --scale worker=2`. In the test shell, set `DISPATCH_TEST_URL` to its local API URL, `DISPATCH_TEST_COMPOSE_PROJECT=tomato-dispatch-test`, and the matching `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Run `npm test -- tests/dispatch.integration.test.ts`.

## Live order tracking

The owning customer can open `GET /api/orders/:id/track` with their bearer token. For example, use this command with the local Compose API.

```sh
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" "http://127.0.0.1:3000/api/orders/$ORDER_ID/track"
```

The first SSE event is `snapshot`. Updates are named `status` when the order version changes, `location` for a rider fix change, and `eta` when a change to the rider's other stops changes this order's estimate. Each event carries the same JSON shape.

```text
event: location
data: {"order_id":"11111111-1111-4111-8111-111111111111","version":5,"status":"PICKED_UP","payment_status":"SUCCEEDED","dispatch_status":"ASSIGNED","rider_id":"22222222-2222-4222-8222-222222222222","rider_location":{"lat":19.076,"lng":72.8777,"last_seen_at":"2026-01-01T12:00:00.000Z","sequence":42},"eta_seconds":480,"remaining_stops":2}
```

### ETA assumptions

Pending pickups come first, then deliveries, each in assignment order. Completed pickups and deliveries are removed as the rider progresses. The estimate sums all remaining legs through the customer's delivery, including earlier stops for the rider's other orders. Each leg uses straight-line distance multiplied by 1.25 and a fixed speed of 20 km/h. It adds 60 seconds for each earlier pickup and 30 seconds for each earlier drop-off. This is a distance-based estimate with fixed travel and dwell assumptions. Location and ETA are `null` when a rider fix is unavailable or 60 seconds old. A delivered order reports an ETA and stop count of zero.

Use streaming `fetch` in browsers to send the bearer header. On reconnect, read the fresh snapshot. A stream sends a keep-alive comment every 15 seconds and closes after delivery or cancellation. Redis carries change notifications, and the API reads current state with short PostgreSQL queries. The worker publishes committed order changes from the outbox. Set your HTTPS reverse proxy to pass the stream through without buffering.

To run the tracking integration suite, enable evaluator access and the mock payment webhook on the local Compose stack, set `TRACKING_TEST_URL` to the API URL and `PAYMENT_WEBHOOK_SECRET` to the stack's signing secret, then run `npm test -- tests/tracking.integration.test.ts`. If you use a custom Compose project name, set `TRACKING_TEST_COMPOSE_PROJECT` as well.

## Order support and delay classification

The owning customer can ask about order status, arrival time, or delays with `POST /api/support/ask`. Send their bearer token and a JSON body such as the following. The API also accepts `message` in place of `question`.

```json
{
  "order_id": "11111111-1111-4111-8111-111111111111",
  "question": "Why is my order late?"
}
```

The response includes an answer, the stored order state, the tracking ETA when available, and a machine-readable `delay` classification. Admins can use `GET /api/ops/delay-reasons?order_id=...` for the same classification plus evidence such as expired offers and the last assignment release.

The classifier measures elapsed time from the stored stage transitions. Its thresholds are 5 minutes for payment or restaurant acceptance, 20 minutes for preparation, 2 minutes for dispatch or reassignment, 10 minutes for pickup, and 30 minutes after pickup. These are support thresholds. A classification can report an overdue stage, expired offers, a prior release, or a stale rider location. If timing is missing, `is_delayed` is `null`.

Local intent routing works without a key. Set the existing variables `OPENAI_API_KEY` and `SUPPORT_OPENAI_MODEL` to the Gemini API key and `gemini-3.5-flash-lite` to enable Gemini tool selection. The provider receives the question text. The API controls order lookup, authorization, delay classification, and the wording of the answer. Provider errors fall back to local routing.

To run the support integration suite, enable evaluator access, seed the admin, and set `SUPPORT_TEST_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and `PAYMENT_WEBHOOK_SECRET` to match the test stack. Set `SUPPORT_TEST_COMPOSE_PROJECT` for a custom Compose project. Run `npm test -- tests/support.integration.test.ts`.

## Dispatch simulator

The simulator defaults to 200 orders, 100 moving riders, and a 120-second load window. It provisions evaluator actors, creates and pays orders, marks them ready, and drives rider location, offer acceptance, pickup, and delivery through the HTTP API. The workload uses four-second waves across up to ten restaurant locations. Riders ping every five seconds and race duplicate acceptance requests for every tenth order. Pickup and delivery times are shortened for the benchmark.

Use a fresh local Compose project for each run so riders from an earlier run cannot receive offers for the current workload. In PowerShell, start the stack with evaluator access and the mock webhook enabled.

```powershell
$env:ENABLE_EVAL = 'true'
$env:PAYMENT_WEBHOOK_SECRET = 'whsec_aiopen_r2_test'
docker compose -p tomato-sim-200 up --build --detach --wait --scale worker=2
npm run simulate -- --compose-project tomato-sim-200
```

After that run, stop its stack and use a new project for the 300-order run.

```powershell
docker compose -p tomato-sim-200 stop
docker compose -p tomato-sim-300 up --detach --wait --scale worker=2
npm run simulate -- --compose-project tomato-sim-300 --orders 300 --riders 100 --duration-seconds 120
```

Use `--api-url` if the stack's API listens on a port other than 3000. Supply `PAYMENT_WEBHOOK_SECRET` to the simulator when the stack uses a different signing secret.

The JSON report separates events completed inside the load window from final totals after a delivery drain of up to 20 seconds. The PostgreSQL audit reports p50, p95, p99, and maximum time from `READY` to first offer and first accepted assignment. It checks assignment histories for overlapping intervals on the same order and intervals in which a rider exceeded capacity, including assignments that ended during the run. A sequential reassignment is valid. The simulator exits with a nonzero status if a workload misses its assignment target, produces request errors, sees unexpected offer conflicts, fails a duplicate-acceptance race, or violates an audited invariant.

For a repeatable CI run, open **Actions → Dispatch performance → Run workflow**. It creates a fresh stack with two workers, runs the 300-order scenario, and uploads `dispatch-benchmark.json` as the `dispatch-benchmark` artifact when the simulator emits a report.

Local Docker Compose results with two workers, 100 moving riders, and capacity two per rider:

| Metric                                     |                 200 orders |                   300 orders |
| ------------------------------------------ | -------------------------: | ---------------------------: |
| Assigned within 120 seconds                |                        200 |                          300 |
| READY to first offer, p95                  |                     354 ms |                       374 ms |
| READY to assignment, p50 / p95 / p99 / max | 567 / 914 / 964 / 1,013 ms | 581 / 962 / 1,025 / 1,038 ms |
| Double-assigned orders                     |                          0 |                            0 |
| Rider capacity violations                  |                          0 |                            0 |
| Duplicate acceptance attempts rejected     |                    20 / 20 |                      30 / 30 |

In the 300-order run, 282 deliveries completed inside the 120-second window. The remaining 18 completed during the drain, for a run duration of 128.3 seconds after actor setup.

Excerpt from the 300-order simulator report:

```json
{
  "passed": true,
  "requestedOrders": 300,
  "assignedInWindow": 300,
  "unexpectedOfferConflicts": 0,
  "audit": {
    "readyToFirstAssignmentMs": {
      "p50": 581,
      "p95": 962,
      "p99": 1025,
      "max": 1038
    },
    "doubleAssignedOrders": 0,
    "capacityViolations": 0
  }
}
```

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

## Deploy on Azure

The live deployment runs Docker Compose in `/opt/tomato-live` on `tomato-live-vm` in the `tomato-live-rg` resource group. Nginx terminates HTTPS and forwards requests to the API on `127.0.0.1:3000` with SSE buffering disabled. PostgreSQL and Redis are on the private Compose network. The public firewall allows TCP 80 and 443.

### Deployment environment

Keep these values in a root-readable `/opt/tomato-live/.env` with mode `0600`.

| Variable                                    | Purpose                                                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                                  | Use `production` on Azure.                                                                                |
| `API_BIND_ADDRESS`                          | Use `127.0.0.1` behind Nginx.                                                                             |
| `JWT_SECRET`                                | Deployment-specific signing secret of at least 32 characters.                                             |
| `POSTGRES_PASSWORD`, `COMPOSE_DATABASE_URL` | Matching PostgreSQL password and connection URL for the Compose database.                                 |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`             | Seed the initial admin when migrations run.                                                               |
| `ENABLE_EVAL`                               | Set to `true` for the hackathon evaluator.                                                                |
| `PAYMENT_WEBHOOK_SECRET`                    | Signing secret for the mock payment webhook.                                                              |
| `OPENAI_API_KEY`, `SUPPORT_OPENAI_MODEL`    | Gemini API key and model under the existing setting names. Restart the API container after updating them. |

### Release and migration

From an Azure Run Command shell or an authorized VM shell with Docker access, check out the release commit and build it. Run migrations before starting the new processes. Execute the commands in order and stop if any command fails.

```bash
cd /opt/tomato-live
git fetch origin main
git checkout --detach <release-commit>
docker compose build
docker compose up -d --wait postgres redis
docker compose stop api worker
docker compose up --no-deps --force-recreate --exit-code-from migrate migrate
docker compose up -d --wait --no-deps api worker
curl --fail --retry 10 --retry-delay 3 https://4.224.19.227/ready
```

### Restart verification

Docker and Nginx start at boot. Compose gives the API, worker, PostgreSQL, and Redis the `unless-stopped` restart policy. Restart the VM with `az vm restart --resource-group tomato-live-rg --name tomato-live-vm` on the intended Azure subscription. Wait for public `/ready` and check it again more than 20 seconds later to confirm a fresh worker heartbeat. Use `docker compose ps` and `docker compose logs api worker` on the VM to diagnose startup failures. A routine VM restart keeps the existing database volume.

### Verify Gemini support

After deploying the Gemini provider patch, configure the two provider settings securely and run `docker compose up -d --wait --no-deps api` from `/opt/tomato-live`. In Swagger, authorize with a customer token and ask “Where is my order?” and “Why is my order late?” for an order that customer owns. Compare the status and delay details with the order record. Check the Gemini project for provider activity. The API logs `using local routing` when a provider call fails.

### Render alternative

The [Render Blueprint](render.yaml) is an alternative for paid hosting with a separate API, worker, PostgreSQL, and Redis-compatible Key Value. Its pre-deploy step applies database migrations. [Render Blueprint documentation](https://render.com/docs/blueprint-spec)
