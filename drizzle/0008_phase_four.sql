CREATE TABLE `mailbox_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`at` text NOT NULL,
	`action` text NOT NULL,
	`mode` text NOT NULL,
	`count` integer NOT NULL,
	`details` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailbox_body_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`client_key` text NOT NULL,
	`expires_at` text NOT NULL,
	`answer` text
);
--> statement-breakpoint
CREATE TABLE `mailbox_catalog` (
	`id` integer PRIMARY KEY NOT NULL,
	`snapshot` text NOT NULL,
	`observed_at` text NOT NULL,
	`complete` integer NOT NULL,
	`indexed` integer NOT NULL,
	`labels` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailbox_index` (
	`snapshot` text NOT NULL,
	`id` text NOT NULL,
	`sender` text NOT NULL,
	`address` text NOT NULL,
	`subject` text NOT NULL,
	`date` text NOT NULL,
	`day` text NOT NULL,
	`url` text NOT NULL,
	`labels` text NOT NULL,
	`attached` integer NOT NULL,
	PRIMARY KEY(`snapshot`, `id`)
);
--> statement-breakpoint
CREATE INDEX `mailbox_snapshot_date` ON `mailbox_index` (`snapshot`,`date`,`id`);--> statement-breakpoint
CREATE INDEX `mailbox_snapshot_sender` ON `mailbox_index` (`snapshot`,`address`);--> statement-breakpoint
CREATE TABLE `mailbox_profiles` (
	`id` text PRIMARY KEY NOT NULL,
	`profile` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mailbox_rule_history` (
	`id` text NOT NULL,
	`version` integer NOT NULL,
	`at` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`rule` text NOT NULL,
	PRIMARY KEY(`id`, `version`)
);
--> statement-breakpoint
CREATE TABLE `mailbox_state` (
	`id` text NOT NULL,
	`kind` text NOT NULL,
	`value` text NOT NULL,
	`at` text NOT NULL,
	`action_id` text NOT NULL,
	PRIMARY KEY(`id`, `kind`)
);
