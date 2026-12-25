CREATE TABLE `gmail_direct_changes` (
	`batch` text NOT NULL,
	`id` text NOT NULL,
	`metadata` text,
	PRIMARY KEY(`batch`, `id`)
);
--> statement-breakpoint
CREATE TABLE `gmail_direct_connection` (
	`owner` text PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`configuration` text NOT NULL,
	`tokens` text
);
--> statement-breakpoint
CREATE TABLE `gmail_direct_sync` (
	`owner` text PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`revision` text NOT NULL,
	`cursor` text,
	`synced_at` text,
	`job` text
);
