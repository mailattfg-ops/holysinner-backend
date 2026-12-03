ALTER TABLE "sales" ADD COLUMN "points_earned" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Bills made before this column: what checkout gave them (floor(total / 100) × points per ₹100), customers only.
UPDATE "sales" SET "points_earned" = floor("total" / 100)::int * coalesce((SELECT "points_per100" FROM "settings" WHERE "id" = 1), 1) WHERE "customer_id" IS NOT NULL;
