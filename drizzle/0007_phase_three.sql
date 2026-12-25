CREATE TABLE `phase3_cases` (
	`id` text PRIMARY KEY NOT NULL,
	`record` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `phase3_decision_events` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`kind` text NOT NULL,
	`value` text NOT NULL,
	`at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `phase3_decision_message_kind` ON `phase3_decision_events` (`message_id`,`kind`,`at`);--> statement-breakpoint
CREATE TABLE `phase3_sources` (
	`version` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`rules` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `site_push_delivery` (
	`event_id` text NOT NULL,
	`subscription_id` text NOT NULL,
	`status` text NOT NULL,
	`at` text NOT NULL,
	`http_status` integer,
	PRIMARY KEY(`event_id`, `subscription_id`)
);
--> statement-breakpoint
CREATE TABLE `site_push_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`subscription` text NOT NULL,
	`created_at` text NOT NULL
);
