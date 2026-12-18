INSERT INTO plugin (id, source, enabled, created_at, updated_at)
SELECT id, source, install_state = 'installed-enabled', created_at, updated_at
FROM plugin_installation;
--> statement-breakpoint
UPDATE plugin_component
SET enabled = COALESCE((SELECT is_active FROM mcp_server WHERE id = plugin_component.target_id), 0)
WHERE kind = 'mcp';
--> statement-breakpoint
UPDATE plugin_component
SET enabled = COALESCE((SELECT is_enabled FROM agent_global_skill WHERE id = plugin_component.target_id), 0)
WHERE kind = 'skill';
--> statement-breakpoint
INSERT INTO mcp_tool_override (server_id, tool_name, enabled, auto_approve)
SELECT server_id, tool_name, MIN(enabled), MIN(auto_approve)
FROM (
  SELECT s.id AS server_id, item.value AS tool_name, 0 AS enabled, NULL AS auto_approve
  FROM mcp_server s, json_each(s.disabled_tools) item WHERE item.type = 'text'
  UNION ALL
  SELECT s.id, item.value, NULL, 0
  FROM mcp_server s, json_each(s.disabled_auto_approve_tools) item WHERE item.type = 'text'
)
GROUP BY server_id, tool_name;
