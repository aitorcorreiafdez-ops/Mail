import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";

export const demoEvents = sqliteTable("demo_events", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  viewer: text("viewer").notNull(),
  operationId: text("operation_id").notNull(),
  kind: text("kind", { enum: ["decision", "draft"] }).notNull(),
  sample: text("sample"),
  value: text("value").notNull(),
  at: text("at").notNull(),
}, table => [
  unique("demo_events_viewer_operation").on(table.viewer, table.operationId),
  index("demo_events_viewer_kind_date").on(table.viewer, table.kind, table.at, table.sequence),
  check("demo_events_content", sql`
    (${table.kind} = 'draft' AND ${table.sample} IS NULL AND length(${table.value}) BETWEEN 1 AND 700)
    OR (${table.kind} = 'decision' AND ${table.sample} IS NOT NULL
        AND ${table.sample} IN ('benefit', 'offer') AND ${table.value} IN ('keep', 'pending', 'trash'))
  `),
]);

export const gmailCounts = sqliteTable("gmail_counts", {
  id: integer("id").primaryKey(),
  inbox: integer("inbox").notNull(),
  inboxUnread: integer("inbox_unread").notNull(),
  unread: integer("unread").notNull(),
  observedAt: text("observed_at").notNull(),
  source: text("source").notNull().default("chatgpt"),
  priorityPayload: text("priority_payload").notNull().default("{}"),
  priorityAt: text("priority_at"),
}, table => [
  check("gmail_counts_single_row", sql`${table.id} = 1`),
  check("gmail_counts_consistent", sql`
    ${table.inboxUnread} >= 0 AND ${table.inbox} >= ${table.inboxUnread}
      AND ${table.unread} >= ${table.inboxUnread}
  `),
]);

export const senderRules = sqliteTable("sender_rules", {
  viewer: text("viewer").notNull(),
  address: text("address").notNull(),
  content: text("content").notNull(),
  exceptions: text("exceptions").notNull(),
  updatedAt: text("updated_at").notNull(),
}, table => [
  primaryKey({ columns: [table.viewer, table.address] }),
]);

export const automaticTrashEvents = sqliteTable("automatic_trash_events", {
  viewer: text("viewer").notNull(),
  messageId: text("message_id").notNull(),
  address: text("address").notNull(),
  trashedAt: text("trashed_at").notNull(),
  trashedOn: text("trashed_on").notNull(),
}, table => [
  primaryKey({ columns: [table.viewer, table.messageId] }),
  index("automatic_trash_viewer_date").on(table.viewer, table.trashedOn, table.address),
]);

export const workPilotRuns = sqliteTable("work_pilot_runs", {
  runId: text("run_id").primaryKey(),
  savedAt: text("saved_at").notNull(),
  gmailObservedAt: text("gmail_observed_at"),
  inbox: integer("inbox"),
  inboxUnread: integer("inbox_unread"),
  unread: integer("unread"),
  reviewCount: integer("review_count").notNull(),
});

export const workPilotReviews = sqliteTable("work_pilot_reviews", {
  messageId: text("message_id").primaryKey(),
  title: text("title").notNull(),
  url: text("url").notNull(),
  category: text("category").notNull(),
  reason: text("reason").notNull(),
  complete: integer("complete").notNull(),
  runId: text("run_id").notNull(),
  savedAt: text("saved_at").notNull(),
});

export const workPilotReconciliations = sqliteTable("work_pilot_reconciliations", {
  messageId: text("message_id").primaryKey(),
  category: text("category").notNull(),
  reason: text("reason").notNull(),
  reviewedAt: text("reviewed_at").notNull(),
});

export const phase3Sources = sqliteTable("phase3_sources", {
  version: text("version").primaryKey(),
  source: text("source").notNull(),
  rules: text("rules").notNull(),
});

export const phase3Cases = sqliteTable("phase3_cases", {
  id: text("id").primaryKey(),
  record: text("record").notNull(),
});

export const phase3DecisionEvents = sqliteTable("phase3_decision_events", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull(),
  kind: text("kind").notNull(),
  value: text("value").notNull(),
  at: text("at").notNull(),
}, table => [index("phase3_decision_message_kind").on(table.messageId, table.kind, table.at)]);

export const sitePushSubscriptions = sqliteTable("site_push_subscriptions", {
  id: text("id").primaryKey(),
  subscription: text("subscription").notNull(),
  createdAt: text("created_at").notNull(),
});

export const sitePushDelivery = sqliteTable("site_push_delivery", {
  eventId: text("event_id").notNull(),
  subscriptionId: text("subscription_id").notNull(),
  status: text("status").notNull(),
  at: text("at").notNull(),
  httpStatus: integer("http_status"),
}, table => [primaryKey({ columns: [table.eventId, table.subscriptionId] })]);

export const mailboxIndex = sqliteTable("mailbox_index", {
  snapshot: text("snapshot").notNull(),
  id: text("id").notNull(),
  sender: text("sender").notNull(),
  address: text("address").notNull(),
  subject: text("subject").notNull(),
  date: text("date").notNull(),
  day: text("day").notNull(),
  url: text("url").notNull(),
  labels: text("labels").notNull(),
  attached: integer("attached").notNull(),
}, table => [
  primaryKey({ columns: [table.snapshot, table.id] }),
  index("mailbox_snapshot_date").on(table.snapshot, table.date, table.id),
  index("mailbox_snapshot_sender").on(table.snapshot, table.address),
]);

export const mailboxCatalog = sqliteTable("mailbox_catalog", {
  id: integer("id").primaryKey(),
  snapshot: text("snapshot").notNull(),
  observedAt: text("observed_at").notNull(),
  complete: integer("complete").notNull(),
  indexed: integer("indexed").notNull(),
  labels: text("labels").notNull(),
});

export const mailboxProfiles = sqliteTable("mailbox_profiles", {
  id: text("id").primaryKey(),
  profile: text("profile").notNull(),
});

export const mailboxActions = sqliteTable("mailbox_actions", {
  id: text("id").primaryKey(),
  at: text("at").notNull(),
  action: text("action").notNull(),
  mode: text("mode").notNull(),
  count: integer("count").notNull(),
  details: text("details").notNull(),
});

export const mailboxState = sqliteTable("mailbox_state", {
  id: text("id").notNull(),
  kind: text("kind").notNull(),
  value: text("value").notNull(),
  at: text("at").notNull(),
  actionId: text("action_id").notNull(),
}, table => [primaryKey({ columns: [table.id, table.kind] })]);

export const mailboxRuleHistory = sqliteTable("mailbox_rule_history", {
  id: text("id").notNull(),
  version: integer("version").notNull(),
  at: text("at").notNull(),
  kind: text("kind").notNull(),
  status: text("status").notNull(),
  rule: text("rule").notNull(),
}, table => [primaryKey({ columns: [table.id, table.version] })]);

export const mailboxBodyRequests = sqliteTable("mailbox_body_requests", {
  id: text("id").primaryKey(),
  messageId: text("message_id").notNull(),
  clientKey: text("client_key").notNull(),
  expiresAt: text("expires_at").notNull(),
  answer: text("answer"),
});

export const pushPreferences = sqliteTable("push_preferences", {
  owner: text("owner").primaryKey(),
  values: text("preferences").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const pushTestSlots = sqliteTable("push_test_slots", {
  subscriptionId: text("subscription_id").primaryKey(),
  lastTest: integer("last_test").notNull(),
});

export const mailboxSyncState = sqliteTable("mailbox_sync_state", {
  snapshot: text("snapshot").primaryKey(),
  revision: integer("revision").notNull(),
  arrivalsAt: text("arrivals_at"),
  observedAt: text("observed_at").notNull(),
  mode: text("mode").notNull(),
  receipt: text("receipt").notNull(),
});

export const mailboxSyncRuns = sqliteTable("mailbox_sync_runs", {
  id: text("id").primaryKey(),
  snapshot: text("snapshot").notNull(),
  digest: text("digest").notNull(),
  claim: text("claim").notNull(),
  receipt: text("receipt").notNull(),
});

export const gmailDirectConnection = sqliteTable("gmail_direct_connection", {
  owner: text("owner").primaryKey(),
  generation: text("generation").notNull(),
  configuration: text("configuration").notNull(),
  tokens: text("tokens"),
});

export const gmailDirectSync = sqliteTable("gmail_direct_sync", {
  owner: text("owner").primaryKey(),
  generation: text("generation").notNull(),
  revision: text("revision").notNull(),
  cursor: text("cursor"),
  syncedAt: text("synced_at"),
  job: text("job"),
});

export const gmailDirectChanges = sqliteTable("gmail_direct_changes", {
  batch: text("batch").notNull(),
  id: text("id").notNull(),
  metadata: text("metadata"),
}, table => [primaryKey({ columns: [table.batch, table.id] })]);
