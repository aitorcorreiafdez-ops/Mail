CREATE TABLE `gmail_counts` (
	`id` integer PRIMARY KEY NOT NULL,
	`inbox` integer NOT NULL,
	`inbox_unread` integer NOT NULL,
	`unread` integer NOT NULL,
	`observed_at` text NOT NULL,
	CONSTRAINT "gmail_counts_single_row" CHECK("gmail_counts"."id" = 1),
	CONSTRAINT "gmail_counts_consistent" CHECK(
    "gmail_counts"."inbox_unread" >= 0 AND "gmail_counts"."inbox" >= "gmail_counts"."inbox_unread"
      AND "gmail_counts"."unread" >= "gmail_counts"."inbox_unread"
  )
);
