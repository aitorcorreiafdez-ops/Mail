CREATE TABLE `push_preferences` (
	`owner` text PRIMARY KEY NOT NULL,
	`preferences` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `push_test_slots` (
	`subscription_id` text PRIMARY KEY NOT NULL,
	`last_test` integer NOT NULL
);
