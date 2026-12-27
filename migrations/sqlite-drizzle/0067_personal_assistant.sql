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
CREATE TABLE `assistant_project` (
	`workspace_id` text PRIMARY KEY NOT NULL,
	`instructions` text DEFAULT '' NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`managed` integer DEFAULT false NOT NULL,
	`operation_key` text,
	`created_name` text,
	`agent_id` text,
	`main_session_id` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `agent_workspace`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`main_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "assistant_project_binding_check" CHECK(("assistant_project"."agent_id" IS NULL) = ("assistant_project"."main_session_id" IS NULL)),
	CONSTRAINT "assistant_project_state_check" CHECK("assistant_project"."state" IN ('active','paused','archived') AND "assistant_project"."revision" > 0),
	CONSTRAINT "assistant_project_managed_check" CHECK(("assistant_project"."managed" = 1 AND "assistant_project"."operation_key" IS NOT NULL AND "assistant_project"."created_name" IS NOT NULL)
      OR ("assistant_project"."managed" = 0 AND "assistant_project"."operation_key" IS NULL AND "assistant_project"."created_name" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_project_operationKey_unique` ON `assistant_project` (`operation_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_project_agentId_unique` ON `assistant_project` (`agent_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_project_mainSessionId_unique` ON `assistant_project` (`main_session_id`);--> statement-breakpoint
CREATE TABLE `assistant_work` (
	`delivery_id` text PRIMARY KEY NOT NULL,
	`work_ref` text NOT NULL,
	`revision` integer NOT NULL,
	`owner_session_id` text NOT NULL,
	`source_id` text NOT NULL,
	`item` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`title` text NOT NULL,
	`session_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`workspace_id` text NOT NULL,
	`environment_id` text,
	`parent_delivery_id` text,
	`joint_items` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`owner_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "assistant_work_indices_check" CHECK("assistant_work"."revision" > 0 AND "assistant_work"."item" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_work_source_item_uq` ON `assistant_work` (`owner_session_id`,`source_id`,`item`);--> statement-breakpoint
CREATE UNIQUE INDEX `assistant_work_revision_uq` ON `assistant_work` (`work_ref`,`revision`);--> statement-breakpoint
CREATE INDEX `assistant_work_parent_idx` ON `assistant_work` (`parent_delivery_id`) WHERE "assistant_work"."parent_delivery_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `assistant_work_session_idx` ON `assistant_work` (`session_id`);--> statement-breakpoint
CREATE INDEX `assistant_work_workspace_idx` ON `assistant_work` (`workspace_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `personal_assistant` (
	`scope` text PRIMARY KEY NOT NULL,
	`agent_id` text,
	`main_session_id` text,
	FOREIGN KEY (`agent_id`) REFERENCES `agent`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`main_session_id`) REFERENCES `agent_session`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "personal_assistant_global_scope_check" CHECK("personal_assistant"."scope" = 'global')
);
--> statement-breakpoint
ALTER TABLE `agent_session` ADD `purpose` text DEFAULT 'ordinary' NOT NULL;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `plan_revision` integer;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `operation_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `operation_kind` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `handoff_at` integer;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `target_session_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `input_message_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `assistant_message_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `execution_started_at` integer;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `result_ref` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `requested_delivery` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `local_publication_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `owner_awareness_input_id` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `work_ref` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `observation_ref` text;--> statement-breakpoint
ALTER TABLE `agent_task_run` ADD `observed_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_run_managed_occurrence_uq` ON `agent_task_run` (`task_id`,`plan_revision`,`scheduled_at`) WHERE "agent_task_run"."plan_revision" IS NOT NULL AND "agent_task_run"."operation_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_run_managed_operation_uq` ON `agent_task_run` (`task_id`,`operation_id`) WHERE "agent_task_run"."plan_revision" IS NOT NULL AND "agent_task_run"."operation_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_task_run_target_status_idx` ON `agent_task_run` (`target_session_id`,`status`) WHERE "agent_task_run"."target_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_task_run_owner_awareness_idx` ON `agent_task_run` (`owner_awareness_input_id`) WHERE "agent_task_run"."owner_awareness_input_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_task_run_managed_reply_uq` ON `agent_task_run` (`assistant_message_id`) WHERE "agent_task_run"."assistant_message_id" IS NOT NULL;