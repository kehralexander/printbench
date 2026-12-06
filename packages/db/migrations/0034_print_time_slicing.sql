CREATE TYPE "public"."slice_status" AS ENUM('queued', 'slicing', 'done', 'failed');--> statement-breakpoint
CREATE TABLE "print_slices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"model_file_id" uuid,
	"request_id" uuid,
	"host_id" uuid NOT NULL,
	"machine_profile" text NOT NULL,
	"process_profile" text NOT NULL,
	"filament_profile" text NOT NULL,
	"status" "slice_status" DEFAULT 'queued' NOT NULL,
	"error" text,
	"gcode_key" text,
	"remote_name" text NOT NULL,
	"size_bytes" integer,
	"estimated_min" integer,
	"filament_g" numeric(10, 2),
	"printer_model" text,
	"slicer_version" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "slicer_catalog" (
	"id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "print_hosts" ADD COLUMN "printer_model" text;--> statement-breakpoint
ALTER TABLE "print_hosts" ADD COLUMN "slicing" jsonb;--> statement-breakpoint
ALTER TABLE "print_requests" ADD COLUMN "slice_id" uuid;--> statement-breakpoint
ALTER TABLE "print_slices" ADD CONSTRAINT "print_slices_host_id_print_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."print_hosts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "print_slices" ADD CONSTRAINT "print_slices_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "print_slices_request_idx" ON "print_slices" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "print_slices_remote_name_idx" ON "print_slices" USING btree ("remote_name");