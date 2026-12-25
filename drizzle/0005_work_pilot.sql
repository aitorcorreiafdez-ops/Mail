CREATE TABLE `work_pilot_reviews` (
	`message_id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`url` text NOT NULL,
	`category` text NOT NULL,
	`reason` text NOT NULL,
	`complete` integer NOT NULL,
	`run_id` text NOT NULL,
	`saved_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `work_pilot_runs` (
	`run_id` text PRIMARY KEY NOT NULL,
	`saved_at` text NOT NULL,
	`gmail_observed_at` text,
	`inbox` integer,
	`inbox_unread` integer,
	`unread` integer,
	`review_count` integer NOT NULL
);
