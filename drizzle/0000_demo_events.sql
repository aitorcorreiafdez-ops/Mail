CREATE TABLE `demo_events` (
	`sequence` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`viewer` text NOT NULL,
	`operation_id` text NOT NULL,
	`kind` text NOT NULL,
	`sample` text,
	`value` text NOT NULL,
	`at` text NOT NULL,
	CONSTRAINT "demo_events_content" CHECK(
    ("demo_events"."kind" = 'draft' AND "demo_events"."sample" IS NULL AND length("demo_events"."value") BETWEEN 1 AND 700)
    OR ("demo_events"."kind" = 'decision' AND "demo_events"."sample" IS NOT NULL
        AND "demo_events"."sample" IN ('benefit', 'offer') AND "demo_events"."value" IN ('keep', 'pending', 'trash'))
  )
);
--> statement-breakpoint
CREATE INDEX `demo_events_viewer_kind_date` ON `demo_events` (`viewer`,`kind`,`at`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `demo_events_viewer_operation` ON `demo_events` (`viewer`,`operation_id`);