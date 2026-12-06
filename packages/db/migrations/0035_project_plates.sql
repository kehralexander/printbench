ALTER TABLE "model_files" ADD COLUMN "plates" jsonb;--> statement-breakpoint
ALTER TABLE "model_files" ADD COLUMN "plates_version" integer;--> statement-breakpoint
ALTER TABLE "print_slices" ADD COLUMN "plate" integer;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "plate" integer;