CREATE TABLE `automatic_trash_events` (
	`viewer` text NOT NULL,
	`message_id` text NOT NULL,
	`address` text NOT NULL,
	`trashed_at` text NOT NULL,
	`trashed_on` text NOT NULL,
	PRIMARY KEY(`viewer`, `message_id`)
);
--> statement-breakpoint
CREATE INDEX `automatic_trash_viewer_date` ON `automatic_trash_events` (`viewer`,`trashed_on`,`address`);