CREATE INDEX `generation_capture_image_references_index` ON `generation_capture` (`image_references`);--> statement-breakpoint
CREATE INDEX `image_metadata_index` ON `image` (`hash`,`orphaned_at`,`width`,`height`);--> statement-breakpoint
CREATE INDEX `image_orphaned_at_index` ON `image` (`orphaned_at`);