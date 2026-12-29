CREATE TABLE `connection_provider` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`display_name` text NOT NULL,
	`request_url` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `connection_provider_display_name_ci` ON `connection_provider` (lower("display_name"));--> statement-breakpoint
-- Each connection becomes a provider of its own with the same id, which its encrypted secret is bound to.
INSERT INTO `connection_provider` (`id`, `display_name`, `request_url`) SELECT `id`, `display_name`, `request_url` FROM `connection_profile`;--> statement-breakpoint
CREATE TABLE `__new_connection_secret` (
	`provider_id` integer PRIMARY KEY NOT NULL,
	`format_version` integer NOT NULL,
	`key_id` text NOT NULL,
	`nonce` text NOT NULL,
	`ciphertext` text NOT NULL,
	`tag` text NOT NULL,
	FOREIGN KEY (`provider_id`) REFERENCES `connection_provider`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_connection_secret`("provider_id", "format_version", "key_id", "nonce", "ciphertext", "tag") SELECT "profile_id", "format_version", "key_id", "nonce", "ciphertext", "tag" FROM `connection_secret`;--> statement-breakpoint
DROP TABLE `connection_secret`;--> statement-breakpoint
ALTER TABLE `__new_connection_secret` RENAME TO `connection_secret`;--> statement-breakpoint
-- Altered in place: foreign keys are on here, so dropping this table to rebuild it would clear every Chat's selection.
DROP INDEX `connection_profile_display_name_ci`;--> statement-breakpoint
ALTER TABLE `connection_profile` ADD `provider_id` integer REFERENCES connection_provider(id) ON DELETE cascade;--> statement-breakpoint
UPDATE `connection_profile` SET `provider_id` = `id`;--> statement-breakpoint
CREATE INDEX `connection_profile_provider_idx` ON `connection_profile` (`provider_id`);--> statement-breakpoint
ALTER TABLE `connection_profile` DROP COLUMN `display_name`;--> statement-breakpoint
ALTER TABLE `connection_profile` DROP COLUMN `request_url`;
