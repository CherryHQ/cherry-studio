CREATE TABLE `agent_provider_authorization` (
	`provider_id` text PRIMARY KEY NOT NULL,
	`encrypted_env` text,
	FOREIGN KEY (`provider_id`) REFERENCES `agent_provider`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO agent_provider_authorization (provider_id, encrypted_env)
SELECT p.id,
       CASE WHEN EXISTS (SELECT 1 FROM agent_provider_binding b WHERE b.provider_id = p.id)
            THEN p.encrypted_env ELSE NULL END
FROM agent_provider p
WHERE p.encrypted_env IS NOT NULL;
--> statement-breakpoint
ALTER TABLE `agent_provider` DROP COLUMN `encrypted_env`;
