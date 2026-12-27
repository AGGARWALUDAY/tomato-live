CREATE TYPE "public"."dispatch_status" AS ENUM('NOT_REQUESTED', 'SEARCHING', 'OFFERED', 'ASSIGNED', 'COMPLETED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."offer_status" AS ENUM('PENDING', 'ACCEPTED', 'EXPIRED', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "dispatch_alerts" (
	"assignment_id" uuid PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rider_offers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"rider_id" uuid NOT NULL,
	"status" "offer_status" DEFAULT 'PENDING' NOT NULL,
	"round" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "dispatch_jobs" ADD COLUMN "round" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "dispatch_status" "dispatch_status" DEFAULT 'NOT_REQUESTED' NOT NULL;--> statement-breakpoint
ALTER TABLE "dispatch_alerts" ADD CONSTRAINT "dispatch_alerts_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rider_offers" ADD CONSTRAINT "rider_offers_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rider_offers" ADD CONSTRAINT "rider_offers_rider_id_riders_id_fk" FOREIGN KEY ("rider_id") REFERENCES "public"."riders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rider_offers_one_pending_per_order" ON "rider_offers" USING btree ("order_id") WHERE "rider_offers"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "rider_offers_pending_rider_idx" ON "rider_offers" USING btree ("rider_id","expires_at") WHERE "rider_offers"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "rider_offers_round_rider_idx" ON "rider_offers" USING btree ("order_id","round","rider_id");
--> statement-breakpoint
UPDATE orders SET dispatch_status = CASE
  WHEN status = 'CANCELLED' THEN 'CANCELLED'
  WHEN status = 'DELIVERED' THEN 'COMPLETED'
  WHEN status = 'PICKED_UP' OR EXISTS (
    SELECT 1 FROM assignments WHERE order_id = orders.id AND status = 'ACTIVE'
  ) THEN 'ASSIGNED'
  ELSE 'SEARCHING'
END::dispatch_status
WHERE status IN ('READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
--> statement-breakpoint
UPDATE dispatch_jobs SET status = 'PENDING', lease_until = NULL
WHERE type = 'DISPATCH_ORDER' AND status = 'RUNNING';
--> statement-breakpoint
INSERT INTO dispatch_jobs (order_id, type)
SELECT id, 'DISPATCH_ORDER' FROM orders
WHERE dispatch_status = 'SEARCHING' AND NOT EXISTS (
  SELECT 1 FROM dispatch_jobs
  WHERE order_id = orders.id AND type = 'DISPATCH_ORDER' AND status = 'PENDING'
);
