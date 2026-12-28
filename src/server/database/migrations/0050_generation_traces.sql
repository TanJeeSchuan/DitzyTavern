CREATE TABLE `generation_trace` (
	`message_variant_id` integer NOT NULL,
	`source` text NOT NULL,
	`value` text NOT NULL,
	PRIMARY KEY(`message_variant_id`, `source`),
	FOREIGN KEY (`message_variant_id`) REFERENCES `message_variant`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
-- A Fork used to copy the traces of every Variant it copied, which came to nine tenths of them. A copy keeps its
-- original's position, timestamp and text, and has a later id. Only the first Chat's traces are kept.
CREATE TABLE `_original_trace` AS
SELECT `id` FROM (
	SELECT `d`.`id`, `m`.`conversation_id`,
		first_value(`m`.`conversation_id`) OVER (PARTITION BY `d`.`namespace`, `m`.`position`, `v`.`timestamp`, `v`.`content` ORDER BY `v`.`id`) AS `first_conversation_id`
	FROM `message_variant_data` AS `d` JOIN `message_variant` AS `v` ON `v`.`id` = `d`.`message_variant_id` JOIN `messages` AS `m` ON `m`.`id` = `v`.`message_id`
	WHERE (`d`.`namespace` = 'generation-box' AND `d`.`key` = 'traces') OR (`d`.`namespace` = 'lore-activation' AND `d`.`key` = 'record')
) WHERE `conversation_id` = `first_conversation_id`;
--> statement-breakpoint
INSERT INTO `generation_trace` (`message_variant_id`, `source`, `value`)
SELECT `d`.`message_variant_id`, 'lore', `d`.`value` FROM `message_variant_data` AS `d` JOIN `_original_trace` AS `o` ON `o`.`id` = `d`.`id`
WHERE `d`.`namespace` = 'lore-activation' AND `d`.`value` <> 'null';
--> statement-breakpoint
INSERT INTO `generation_trace` (`message_variant_id`, `source`, `value`)
SELECT `d`.`message_variant_id`, `e`.`key`, `e`.`value`
FROM `message_variant_data` AS `d` JOIN `_original_trace` AS `o` ON `o`.`id` = `d`.`id` JOIN json_each(`d`.`value`) AS `e`
WHERE `d`.`namespace` = 'generation-box';
--> statement-breakpoint
DROP TABLE `_original_trace`;
--> statement-breakpoint
DELETE FROM `message_variant_data` WHERE (`namespace` = 'generation-box' AND `key` = 'traces') OR (`namespace` = 'lore-activation' AND `key` = 'record');
