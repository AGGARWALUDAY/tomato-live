CREATE TABLE "service_heartbeats" (
	"service" text PRIMARY KEY NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL
);
