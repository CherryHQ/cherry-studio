CREATE TABLE `assistant_assignment` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`acceptance` text NOT NULL,
	`reply_anchor` text NOT NULL,
	`project_revision` integer NOT NULL,
	`outcome` text,
	`final_delivery_id` text,
	`review_delivery_id` text,
	`needs_review` integer DEFAULT false NOT NULL,
	`deadline_at` integer NOT NULL,
	FOREIGN KEY (`delivery_id`) REFERENCES `assistant_work`(`delivery_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_assignment_outcome_check" CHECK("assistant_assignment"."project_revision" > 0 AND ("assistant_assignment"."outcome" IS NULL OR "assistant_assignment"."outcome" IN ('success','partial','failed','cancelled'))),
	CONSTRAINT "assistant_assignment_final_check" CHECK(("assistant_assignment"."outcome" IS NULL) = ("assistant_assignment"."final_delivery_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_assignment_finalDeliveryId_unique` ON `assistant_assignment` (`final_delivery_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_assignment_reviewDeliveryId_unique` ON `assistant_assignment` (`review_delivery_id`);--> statement-breakpoint
CREATE INDEX `assistant_assignment_open_idx` ON `assistant_assignment` (`deadline_at`) WHERE "assistant_assignment"."outcome" IS NULL;--> statement-breakpoint
ALTER TABLE `assistant_work` ADD `parent_delivery_id` text;--> statement-breakpoint
ALTER TABLE `assistant_work` ADD `joint_items` text;--> statement-breakpoint
CREATE INDEX `assistant_work_parent_idx` ON `assistant_work` (`parent_delivery_id`) WHERE "assistant_work"."parent_delivery_id" IS NOT NULL;