const test = require("node:test");
const assert = require("node:assert/strict");
const { NotificationDeliveryWorker } = require("../src/services/notificationDeliveryWorker");
const { NotificationDeliveryAttemptRepository } = require("../src/repositories/notificationDeliveryAttemptRepository");
const { DomainEventOutboxRepository } = require("../src/repositories/domainEventOutboxRepository");
const { NotificationDeliveryAttempt } = require("../src/models/notificationDeliveryAttempt");

const organizationId = "org-worker";
const principal = {
  userId: "notification-worker",
  organizationId,
  permissions: ["event:dispatch", "notification:dispatch", "notification:create"]
};

function makeWorker(overrides = {}) {
  const attempt = {
    id: "attempt-1",
    notificationId: "notification-1",
    channel: "email",
    provider: "fake",
    status: "pending",
    attemptNumber: 1,
    maxAttempts: 3,
    idempotencyKey: "logical-delivery-key",
    lockedAt: new Date("2026-12-17T12:00:00.000Z")
  };
  const notification = {
    id: attempt.notificationId,
    organizationId,
    recipientId: "user-1",
    recipientType: "user",
    title: "Appointment update",
    message: "Your appointment changed."
  };
  const updates = [];
  const auditEvents = [];
  let providerCalls = 0;
  const worker = new NotificationDeliveryWorker({
    transaction: async (_principal, _action, work) => work({}),
    outboxRepository: {},
    eventRepository: {},
    notificationEventProcessor: {},
    notificationRepository: { get: async () => notification },
    deliveryAttemptRepository: {
      recoverStale: async () => [],
      claimBatch: async () => [attempt],
      updateStatus: async args => { updates.push(args); return { ...attempt, status: args.status }; },
      createRetry: async args => ({ id: "attempt-2", ...args })
    },
    providerRegistry: { email: { fake: { async send() { providerCalls += 1; return { status: "success", providerMessageId: "provider-1" }; } } } },
    recipientRepository: { isActiveMember: async () => true },
    auditRepository: { create: async ({ event }) => { auditEvents.push(event); } },
    principalFactory: () => principal,
    now: () => new Date("2026-12-17T12:01:00.000Z"),
    logger: { error() {}, warn() {} },
    ...overrides
  });
  return { worker, attempt, notification, updates, auditEvents, get providerCalls() { return providerCalls; } };
}

test("worker rechecks active User membership and suppresses revoked recipients before provider dispatch", async () => {
  const context = makeWorker({
    recipientRepository: { isActiveMember: async () => false },
    recipientAuthorizer: async () => true
  });
  const [result] = await context.worker.processDeliveryAttempts(organizationId);
  assert.equal(result.status, "suppressed");
  assert.equal(result.reason, "recipient_not_authorized");
  assert.equal(context.providerCalls, 0);
  assert.equal(context.updates[0].status, "suppressed");
  assert.equal(context.updates[0].expectedLockedAt, context.attempt.lockedAt);
  assert.equal(context.auditEvents[0].action, "notification.delivery.suppressed");
});

test("worker passes the typed recipient and stable provider idempotency key and marks delivery", async () => {
  let request;
  const context = makeWorker({
    providerRegistry: { email: { fake: { async send(value) { request = value; return { status: "success", providerMessageId: "provider-2" }; } } } }
  });
  const [result] = await context.worker.processDeliveryAttempts(organizationId);
  assert.equal(result.status, "delivered");
  assert.equal(request.recipientType, "user");
  assert.equal(request.recipientId, "user-1");
  assert.equal(request.idempotencyKey, "logical-delivery-key");
  assert.equal(context.updates[0].expectedLockedAt, context.attempt.lockedAt);
});

test("worker stop waits for the in-flight tick before resolving", async () => {
  let releaseTick;
  let startedTick;
  const started = new Promise(resolve => { startedTick = resolve; });
  const { worker } = makeWorker();
  worker.tick = async () => {
    startedTick();
    await new Promise(resolve => { releaseTick = resolve; });
  };
  worker.start([organizationId]);
  await started;
  let stopped = false;
  const stopping = worker.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  releaseTick();
  await stopping;
  assert.equal(stopped, true);
});


test("delivery retries retain the provider idempotency key for the logical communication", async () => {
  const repository = new NotificationDeliveryAttemptRepository({ pool: {} });
  const current = {
    id: "attempt-1", notificationId: "notification-1", channel: "email", provider: "fake",
    status: "failed", attemptNumber: 1, maxAttempts: 3, idempotencyKey: "logical-provider-key"
  };
  repository.get = async () => current;
  repository.create = async ({ attempt }) => attempt;
  const retry = await repository.createRetry({
    principal, failedAttemptId: current.id, availableAt: new Date("2026-12-17T12:05:00.000Z")
  });
  assert.equal(retry.attemptNumber, 2);
  assert.equal(retry.idempotencyKey, current.idempotencyKey);
});

test("delivery status update rejects a worker whose lease was replaced", async () => {
  const staleLease = new Date("2026-12-17T12:00:00.000Z");
  const currentLease = new Date("2026-12-17T12:02:00.000Z");
  const repository = new NotificationDeliveryAttemptRepository({
    pool: { async query(sql, values) {
      if (sql.startsWith("SELECT")) return { rows: [{
        id: "attempt-1", organization_id: organizationId, notification_id: "notification-1", channel: "email",
        provider: "fake", status: "pending", attempt_number: 1, idempotency_key: "key", requested_at: new Date(),
        available_at: new Date(), locked_at: currentLease, max_attempts: 3, metadata: {}
      }] };
      if (sql.startsWith("UPDATE")) return { rows: [] };
      throw new Error("Unexpected query");
    } }
  });
  await assert.rejects(() => repository.updateStatus({
    principal, deliveryAttemptId: "attempt-1", status: "delivered", expectedLockedAt: staleLease
  }), error => error.code === "DELIVERY_LEASE_LOST");
});


test("failed delivery and retry creation share one transaction", async () => {
  const attempt = {
    id: "attempt-atomic", notificationId: "notification-atomic", channel: "email", provider: "fake",
    status: "pending", attemptNumber: 1, maxAttempts: 3, idempotencyKey: "atomic-provider-key",
    lockedAt: new Date("2026-12-17T12:00:00.000Z")
  };
  const transactionActions = [];
  const operationDatabases = [];
  const worker = new NotificationDeliveryWorker({
    transaction: async (_principal, action, work) => {
      transactionActions.push(action);
      const db = { transactionId: action };
      return work(db);
    },
    outboxRepository: {}, eventRepository: {}, notificationEventProcessor: {},
    notificationRepository: { get: async () => ({
      id: attempt.notificationId, organizationId, recipientId: "user-1", recipientType: "user", title: "Subject", message: "Body"
    }) },
    deliveryAttemptRepository: {
      recoverStale: async () => [],
      claimBatch: async () => [attempt],
      updateStatus: async args => { operationDatabases.push(args.db); return { ...attempt, status: args.status }; },
      createRetry: async args => { operationDatabases.push(args.db); return { id: "attempt-atomic-retry", ...args }; }
    },
    providerRegistry: { email: { fake: { async send() { return { status: "failure", failureClass: "retryable", errorCode: "TEMP", errorMessage: "Try again" }; } } } },
    recipientRepository: { isActiveMember: async () => true },
    principalFactory: () => principal,
    now: () => new Date("2026-12-17T12:01:00.000Z"),
    backoff: () => 500,
    logger: { error() {}, warn() {} }
  });
  const [result] = await worker.processDeliveryAttempts(organizationId);
  assert.equal(result.status, "retry_scheduled");
  assert.equal(transactionActions.filter(action => action === "notification.delivery.failed").length, 1);
  assert.equal(operationDatabases.length, 2);
  assert.equal(operationDatabases[0], operationDatabases[1]);
});

test("outbox completion requires the exact lease token", async () => {
  let queryText;
  const repository = new DomainEventOutboxRepository({ pool: { async query(sql) { queryText = sql; return { rows: [] }; } } });
  await assert.rejects(() => repository.markPublished({
    principal, outboxId: "outbox-1", expectedLockedAt: new Date("2026-12-17T12:00:00.000Z")
  }), error => error.code === "OUTBOX_LEASE_LOST");
  assert.match(queryText, /locked_at=\$3/i);
});


test("permanent outbox failures are written to the dead-letter state", async () => {
  let queryValues;
  const repository = new DomainEventOutboxRepository({ pool: {
    async query(_sql, values) {
      queryValues = values;
      return { rows: [{ id: "outbox-1", organization_id: organizationId, event_id: "event-1", event_type: "test.event",
        entity_type: "record", entity_id: "record-1", payload: {}, status: "dead_letter", attempts: 3 }] };
    }
  } });
  const entry = await repository.markFailed({
    principal, outboxId: "outbox-1", expectedLockedAt: new Date("2026-12-17T12:00:00.000Z"),
    error: "permanent failure", terminal: true
  });
  assert.equal(queryValues[4], "dead_letter");
  assert.equal(entry.status, "dead_letter");
});

test("an unconfigured provider leaves the communication pending without consuming a retry", async () => {
  const context = makeWorker({
    providerRegistry: {},
    providerUnavailableDelayMs: 5000
  });
  const [result] = await context.worker.processDeliveryAttempts(organizationId);
  assert.equal(result.status, "provider_unavailable");
  assert.equal(context.updates[0].status, "pending");
  assert.equal(context.updates[0].fields.errorCode, "DELIVERY_PROVIDER_UNAVAILABLE");
  assert.equal(context.updates[0].fields.lockedAt, null);
  assert.ok(context.updates[0].fields.availableAt > new Date("2026-12-17T12:01:00.000Z"));
});


test("external delivery attempts require a stable provider idempotency key", () => {
  assert.throws(() => new NotificationDeliveryAttempt({
    id: "attempt-no-key", organizationId, notificationId: "notification-1", channel: "email"
  }), /stable provider idempotency key/i);
});

test("delivery of a non-User recipient requires an explicit domain authorization policy", async () => {
  const context = makeWorker({
    notificationRepository: { get: async () => ({
      id: "notification-1", organizationId, recipientId: "person-1", recipientType: "person", title: "Subject", message: "Body"
    }) }
  });
  const [blocked] = await context.worker.processDeliveryAttempts(organizationId);
  assert.equal(blocked.status, "suppressed");
  assert.equal(context.providerCalls, 0);

  const authorized = makeWorker({
    notificationRepository: { get: async () => ({
      id: "notification-1", organizationId, recipientId: "person-1", recipientType: "person", title: "Subject", message: "Body"
    }) },
    recipientAuthorizer: async ({ recipient }) => recipient.recipientType === "person" && recipient.recipientId === "person-1"
  });
  const [sent] = await authorized.worker.processDeliveryAttempts(organizationId);
  assert.equal(sent.status, "delivered");
  assert.equal(authorized.providerCalls, 1);
});


test("permanent notification processing failures dead-letter the event without retry", async () => {
  let failureWrite;
  const event = { id: "event-invalid-recipient", organizationId, eventType: "test.event" };
  const outboxEntry = {
    id: "outbox-invalid-recipient", eventId: event.id, attempts: 1,
    lockedAt: new Date("2026-12-17T12:00:00.000Z")
  };
  const worker = new NotificationDeliveryWorker({
    transaction: async (_principal, _action, work) => work({}),
    outboxRepository: {
      recoverStale: async () => [],
      claimBatch: async () => [outboxEntry],
      markFailed: async args => { failureWrite = args; return { status: args.terminal ? "dead_letter" : "failed" }; }
    },
    eventRepository: { get: async () => event },
    notificationEventProcessor: { process: async () => {
      const error = new Error("No recipientId or typed recipient reference could be resolved for the rule");
      error.failureClass = "permanent";
      throw error;
    } },
    notificationRepository: {},
    deliveryAttemptRepository: {},
    principalFactory: () => principal,
    now: () => new Date("2026-12-17T12:01:00.000Z"),
    logger: { error() {}, warn() {} }
  });

  const [result] = await worker.processOrganization(organizationId);
  assert.equal(result.status, "dead_letter");
  assert.equal(failureWrite.terminal, true);
  assert.equal(failureWrite.outboxId, outboxEntry.id);
});
