CREATE INDEX `agent_knowledge_base_reverse_idx` ON `agent_knowledge_base` (`knowledge_base_id`,`agent_id`);--> statement-breakpoint
CREATE INDEX `agent_mcp_server_reverse_idx` ON `agent_mcp_server` (`mcp_server_id`,`agent_id`);--> statement-breakpoint
CREATE INDEX `agent_session_workspace_idx` ON `agent_session` (`workspace_id`);--> statement-breakpoint
CREATE INDEX `agent_session_agent_order_idx` ON `agent_session` (`agent_id`,`order_key`,`id`);--> statement-breakpoint
CREATE INDEX `agent_session_ordinary_order_idx` ON `agent_session` (`task_id`,`order_key`,`id`) WHERE "agent_session"."task_id" IS NULL AND "agent_session"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `agent_session_deleted_at_idx` ON `agent_session` ("deleted_at" desc,`id`) WHERE "agent_session"."deleted_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `agent_session_model_idx` ON `agent_session` (`model`) WHERE "agent_session"."model" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `fe_deleted_created_id_idx` ON `file_entry` (`deleted_at`,`created_at`,`id`);