CREATE TABLE `sender_rules` (
	`viewer` text NOT NULL,
	`address` text NOT NULL,
	`content` text NOT NULL,
	`exceptions` text NOT NULL,
	`updated_at` text NOT NULL,
	PRIMARY KEY(`viewer`, `address`)
);
