import { spawn } from "node:child_process";
import { z } from "zod";

const auditResult = z.object({
  orders: z.int(),
  ready: z.int(),
  offered: z.int(),
  assigned: z.int(),
  delivered: z.int(),
  doubleAssignedOrders: z.int(),
  capacityViolations: z.int(),
  ridersOverCapacity: z.int(),
  ridersWithAssignments: z.int(),
  ridersAtCapacity: z.int(),
  maxActivePerRider: z.int(),
  outsideSimulatedRiderAssignments: z.int(),
  offerLatencyMs: z.array(z.number()),
  assignmentLatencyMs: z.array(z.number()),
});

function uuidArray(ids: string[]) {
  return `ARRAY[${ids.map((id) => `'${z.uuid().parse(id)}'`).join(",")}]::uuid[]`;
}

async function readOnlyQuery(project: string | undefined, statement: string) {
  const client = spawn(
    "docker",
    [
      "compose",
      ...(project ? ["-p", project] : []),
      "exec",
      "-T",
      "postgres",
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "tomato",
      "-d",
      "tomato_live",
    ],
    { timeout: 15_000 },
  );
  const text = await new Promise<string>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    client.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    client.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    client.on("error", reject);
    client.stdin.on("error", reject);
    client.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else
        reject(
          new Error(
            `PostgreSQL audit failed (${code ?? "timeout"}): ${stderr.trim()}`,
          ),
        );
    });
    client.stdin.end(`BEGIN READ ONLY;\n${statement}\nCOMMIT;\n`);
  });
  return auditResult.parse(JSON.parse(text));
}

export async function auditDispatch(
  project: string | undefined,
  orderIds: string[],
  riderIds: string[],
) {
  // These UUIDs come from validated API responses. The SQL runs read-only.
  const result = await readOnlyQuery(
    project,
    `
    WITH observed AS (
      SELECT id, status FROM orders WHERE id = ANY(${uuidArray(orderIds)})
    ), simulated_riders AS (
      SELECT id, capacity FROM riders WHERE id = ANY(${uuidArray(riderIds)})
    ), timings AS (
      SELECT o.id, o.status,
        (SELECT min(created_at) FROM order_history WHERE order_id = o.id AND status = 'READY') AS ready_at,
        (SELECT min(expires_at - interval '30 seconds') FROM rider_offers WHERE order_id = o.id) AS offered_at,
        (SELECT min(assigned_at) FROM assignments WHERE order_id = o.id) AS assigned_at
      FROM observed o
    ), assignment_intervals AS (
      SELECT a.* FROM assignments a JOIN observed o ON o.id = a.order_id
    ), double_assigned AS (
      SELECT DISTINCT a.order_id FROM assignment_intervals a JOIN assignment_intervals b
        ON a.order_id = b.order_id AND a.id < b.id
        AND a.assigned_at < COALESCE(b.ended_at, 'infinity')
        AND b.assigned_at < COALESCE(a.ended_at, 'infinity')
    ), shifts AS (
      SELECT rider_id, assigned_at AS at, 1 AS delta FROM assignments a JOIN simulated_riders r ON r.id = a.rider_id
      UNION ALL
      SELECT rider_id, ended_at AS at, -1 AS delta FROM assignments a JOIN simulated_riders r ON r.id = a.rider_id
        WHERE ended_at IS NOT NULL
    ), changes AS (
      SELECT rider_id, at, sum(delta) AS delta FROM shifts GROUP BY rider_id, at
    ), load AS (
      SELECT rider_id, r.capacity,
        sum(delta) OVER (PARTITION BY rider_id ORDER BY at) AS active
      FROM changes c JOIN simulated_riders r ON r.id = c.rider_id
    ), peak AS (
      SELECT rider_id, max(active) AS active, max(capacity) AS capacity FROM load GROUP BY rider_id
    )
    SELECT json_build_object(
      'orders', count(*),
      'ready', count(ready_at),
      'offered', count(offered_at),
      'assigned', count(assigned_at),
      'delivered', count(*) FILTER (WHERE status = 'DELIVERED'),
      'doubleAssignedOrders', (SELECT count(*) FROM double_assigned),
      'capacityViolations', (SELECT count(*) FROM load WHERE active > capacity),
      'ridersOverCapacity', (SELECT count(*) FROM peak WHERE active > capacity),
      'ridersWithAssignments', (SELECT count(*) FROM peak),
      'ridersAtCapacity', (SELECT count(*) FROM peak WHERE active >= capacity),
      'maxActivePerRider', (SELECT coalesce(max(active), 0) FROM peak),
      'outsideSimulatedRiderAssignments',
        (SELECT count(*) FROM assignment_intervals a WHERE NOT EXISTS
           (SELECT 1 FROM simulated_riders r WHERE r.id = a.rider_id)),
      'offerLatencyMs', coalesce(json_agg(extract(epoch FROM (offered_at - ready_at)) * 1000)
        FILTER (WHERE ready_at IS NOT NULL AND offered_at IS NOT NULL), '[]'),
      'assignmentLatencyMs', coalesce(json_agg(extract(epoch FROM (assigned_at - ready_at)) * 1000)
        FILTER (WHERE ready_at IS NOT NULL AND assigned_at IS NOT NULL), '[]')
    ) FROM timings;
  `,
  );
  const { offerLatencyMs, assignmentLatencyMs, ...counts } = result;
  return {
    ...counts,
    readyToFirstOfferMs: summarize(offerLatencyMs),
    readyToFirstAssignmentMs: summarize(assignmentLatencyMs),
  };
}

export function summarize(samples: number[]) {
  const sorted = samples.toSorted((a, b) => a - b);
  function percentile(fraction: number) {
    const value = sorted[Math.ceil(sorted.length * fraction) - 1];
    return value === undefined ? null : Math.round(value);
  }
  return {
    samples: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    max: percentile(1),
  };
}
