ALTER TABLE `gmail_counts` ADD `source` text DEFAULT 'chatgpt' NOT NULL;--> statement-breakpoint
ALTER TABLE `gmail_counts` ADD `priority_payload` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `gmail_counts` ADD `priority_at` text;