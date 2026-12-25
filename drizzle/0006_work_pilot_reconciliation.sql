CREATE TABLE `work_pilot_reconciliations` (
	`message_id` text PRIMARY KEY NOT NULL,
	`category` text NOT NULL,
	`reason` text NOT NULL,
	`reviewed_at` text NOT NULL
);
