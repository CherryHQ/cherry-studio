CREATE TABLE `vault_key_slot` (
	`kind` text PRIMARY KEY NOT NULL,
	`wrapped_vmk` blob NOT NULL,
	`salt` text,
	`backend_hint` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `vault_secret` (
	`partition` text NOT NULL,
	`secret_key` text NOT NULL,
	`schema_type` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`wrapped_dek` blob NOT NULL,
	`cipher_alg` text DEFAULT 'aes-256-gcm' NOT NULL,
	`ciphertext` blob NOT NULL,
	`cipher_iv` blob NOT NULL,
	`cipher_tag` blob NOT NULL,
	`masked_hint` text,
	`display_name` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`partition`, `secret_key`)
);
