ALTER TABLE `group` ADD `parent_id` text REFERENCES `group`(`id`) ON DELETE RESTRICT;--> statement-breakpoint
CREATE INDEX `group_parent_id_idx` ON `group` (`parent_id`);