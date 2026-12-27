# Tomato Live architecture

## Overview

One Node.js and TypeScript codebase runs as two processes, an API and a worker. PostgreSQL is the source of truth. Redis holds rider locations and carries live notifications.

```mermaid
flowchart LR
  Clients[Customer / Restaurant / Rider / Admin] --> API[Express API]
  Payments[Mock payment provider] -->|signed webhook| API
  API --> PG[(PostgreSQL)]
  API --> Redis[(Redis)]
  Worker["Worker: dispatch, outbox, offline check"] --> PG
  Worker --> Redis
  Redis -->|pub/sub| API
  API -->|SSE| Clients
```

## Data model

| Tables                                                            | Purpose                   |
| ----------------------------------------------------------------- | ------------------------- |
| `users`, `refresh_tokens`, `restaurants`, `riders`, `menu_items`  | Accounts and catalogue    |
| `orders`, `order_items`, `order_history`, `idempotency_keys`      | Order lifecycle           |
| `payments`, `payment_events`                                      | Payment deduplication     |
| `dispatch_jobs`, `rider_offers`, `assignments`, `dispatch_alerts` | Dispatch                  |
| `outbox_events`, `service_heartbeats`                             | Event delivery and health |

## Dispatch

1. Marking an order `READY` inserts a dispatch job in the same transaction.
2. The worker locks the order with `FOR UPDATE SKIP LOCKED` and searches Redis GEO within 5 km.
3. It locks a candidate rider, rechecks capacity and presence, then creates a 30-second offer. Capacity accounts for active assignments and unexpired offers.
4. Acceptance locks the order and rider and checks the deadline with `clock_timestamp()`. A late acceptance returns `409`.
5. After an offer expires, the worker tries the next rider. When it runs out of candidates, a new round starts after five seconds.

Unique indexes allow one pending offer and one active assignment per order. The transaction enforces capacity under the rider row lock.

## Locations and tracking

- Pings every five seconds update Redis. A rider silent for 60 seconds is offline.
- The worker releases and requeues an assignment when the rider goes offline before pickup. After pickup, it records an ops alert.
- Status changes go through the outbox to Redis Pub/Sub, then reach customers over SSE.
- ETA follows the rider's remaining stops. It uses straight-line distance multiplied by 1.25, a speed of 20 km/h, and time at earlier stops.

## Payments

The API verifies HMAC-SHA256 over the raw body and checks the signature timestamp. Event and order constraints prevent a payment from being applied twice.

## Support

Order facts come from the database, and fixed rules classify delays. Gemini selects the lookup tool when configured. Keyword matching handles local routing and provider failures. The API builds answers from templates and stored facts. The environment variable names remain `OPENAI_API_KEY` and `SUPPORT_OPENAI_MODEL`.

## Trade-offs and next steps

- A PostgreSQL job table keeps the queue in the main database and requires workers to poll.
- Redis keeps location writes off PostgreSQL. At larger scale, locations can be partitioned by city or zone.
- A single VM is a single point of failure.
- Rate limiting, route-aware batching, and surge-aware assignment are outside the current implementation.
