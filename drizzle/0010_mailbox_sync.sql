CREATE TABLE `mailbox_sync_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`snapshot` text NOT NULL,
	`digest` text NOT NULL,
	`claim` text NOT NULL,
	`receipt` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailbox_sync_state` (
	`snapshot` text PRIMARY KEY NOT NULL,
	`revision` integer NOT NULL,
	`arrivals_at` text,
	`observed_at` text NOT NULL,
	`mode` text NOT NULL,
	`receipt` text NOT NULL
);
