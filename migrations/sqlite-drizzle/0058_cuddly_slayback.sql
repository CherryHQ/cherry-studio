CREATE TABLE `mcp_event_subscription` (
	`id` text PRIMARY KEY NOT NULL,
	`scope` text NOT NULL,
	`agent_id` text NOT NULL,
	`session_id` text,
	`server_id` text NOT NULL,
	`server_name` text NOT NULL,
	`server_key` text NOT NULL,
	`event_name` text NOT NULL,
	`arguments_json` text,
	`delivery_mode` text NOT NULL,
	`lifecycle` text NOT NULL,
	`expires_at` integer,
	`debounce_ms` integer DEFAULT 3000 NOT NULL,
	`instruction` text NOT NULL,
	`reuse_session` integer DEFAULT false NOT NULL,
	`sticky_session_id` text,
	`permission_profile` text DEFAULT 'readonly_notify' NOT NULL,
	`cursor` text,
	`recent_event_ids_json` text,
	`pending_batch_json` text,
	`consecutive_auto_fires` integer DEFAULT 0 NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`last_error` text,
	`last_fired_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "mcp_event_sub_scope_check" CHECK("mcp_event_subscription"."scope" IN ('session', 'agent')),
	CONSTRAINT "mcp_event_sub_delivery_check" CHECK("mcp_event_subscription"."delivery_mode" IN ('push', 'poll')),
	CONSTRAINT "mcp_event_sub_lifecycle_check" CHECK("mcp_event_subscription"."lifecycle" IN ('once', 'ttl', 'manual', 'persistent')),
	CONSTRAINT "mcp_event_sub_permission_check" CHECK("mcp_event_subscription"."permission_profile" IN ('readonly_notify', 'elevated')),
	CONSTRAINT "mcp_event_sub_status_check" CHECK("mcp_event_subscription"."status" IN ('active', 'paused', 'circuit_open', 'error', 'completed'))
);
--> statement-breakpoint
CREATE INDEX `mcp_event_sub_server_status_idx` ON `mcp_event_subscription` (`server_id`,`status`);--> statement-breakpoint
CREATE INDEX `mcp_event_sub_agent_status_idx` ON `mcp_event_subscription` (`agent_id`,`status`);--> statement-breakpoint
CREATE INDEX `mcp_event_sub_session_idx` ON `mcp_event_subscription` (`session_id`);--> statement-breakpoint
CREATE TABLE `mcp_task` (
	`id` text PRIMARY KEY NOT NULL,
	`server_id` text NOT NULL,
	`server_name` text NOT NULL,
	`server_key` text NOT NULL,
	`remote_task_id` text NOT NULL,
	`tool_name` text NOT NULL,
	`agent_id` text,
	`session_id` text,
	`topic_id` text,
	`status` text NOT NULL,
	`status_message` text,
	`poll_interval_ms` integer,
	`ttl_ms` integer,
	`expires_at` integer,
	`pending_input_requests_json` text,
	`question_digest` text,
	`result_json` text,
	`error_text` text,
	`detached` integer DEFAULT false NOT NULL,
	`cancel_requested_at` integer,
	`pending_wake_status` text,
	`wake_sent_at` integer,
	`last_woke_status` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "mcp_task_status_check" CHECK("mcp_task"."status" IN ('working', 'input_required', 'completed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_task_server_remote_uidx` ON `mcp_task` (`server_id`,`server_key`,`remote_task_id`);--> statement-breakpoint
CREATE INDEX `mcp_task_session_status_idx` ON `mcp_task` (`session_id`,`status`);--> statement-breakpoint
CREATE INDEX `mcp_task_status_expires_idx` ON `mcp_task` (`status`,`expires_at`);--> statement-breakpoint
CREATE INDEX `mcp_task_pending_wake_idx` ON `mcp_task` (`pending_wake_status`);