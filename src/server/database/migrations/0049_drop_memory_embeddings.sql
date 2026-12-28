-- Memory recall no longer embeds claims: the Decision Model judges each one. Traces of earlier Generations lose the
-- embedding evidence and keep the rest. They skipped no claim for being in history, and judged those with a relevance.
UPDATE `message_variant_data` AS `d` SET `value` = json_set(
	json_remove(`d`.`value`, '$."box:memory".trace.embeddingModel', '$."box:memory".trace.embeddingDeadlineMs',
		'$."box:memory".trace.embeddingConfigurationFingerprint', '$."box:memory".trace.semanticShortlistCount',
		'$."box:memory".trace.recentShortlistCount'),
	'$."box:memory".trace.state', CASE `d`.`value` ->> '$."box:memory".trace.state' WHEN 'unconfigured' THEN 'empty' ELSE `d`.`value` ->> '$."box:memory".trace.state' END,
	'$."box:memory".trace.inHistoryCount', 0,
	'$."box:memory".trace.judgedCount', (
		SELECT count(*) FROM json_each(`d`.`value`, '$."box:memory".trace.candidates') AS `c` WHERE json_type(`c`.`value`, '$.relevance') = 'text'
	),
	'$."box:memory".trace.candidates', json((
		SELECT '[' || coalesce(group_concat(json_set(json_remove(`c`.`value`, '$.semanticSimilarity', '$.semanticRank', '$.recentRank'),
			'$.admission', CASE `c`.`value` ->> '$.admission' WHEN 'request-limit' THEN 'not-selected' ELSE `c`.`value` ->> '$.admission' END), ',' ORDER BY `c`.`key`), '') || ']'
		FROM json_each(`d`.`value`, '$."box:memory".trace.candidates') AS `c`
	))
)
WHERE `d`.`namespace` = 'generation-box' AND `d`.`key` = 'traces' AND json_type(`d`.`value`, '$."box:memory".trace.embeddingModel') IS NOT NULL;
--> statement-breakpoint
UPDATE `library_data` SET `value` = json_remove(`value`, '$.embeddingProfileId', '$.embeddingModel') WHERE `namespace` = 'box:memory' AND `key` = 'settings';
--> statement-breakpoint
-- Memory filled this cache, and any Box that embeds fills it again.
DELETE FROM `embedding_cache`;
