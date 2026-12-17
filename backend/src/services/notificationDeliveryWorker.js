const { randomUUID } = require("node:crypto");
const { NotificationEventProcessor } = require("./notificationEventProcessor");

const FAILURE_CLASSES = Object.freeze({
  RETRYABLE: "retryable",
  PERMANENT: "permanent",
  SUPPRESSED: "suppressed"
});

class NotificationDeliveryWorker {
  constructor({
    transaction,
    outboxRepository,
    eventRepository,
    notificationEventProcessor,
    notificationRepository,
    deliveryAttemptRepository,
    providerRegistry = {},
    recipientRepository = null,
    recipientAuthorizer = null,
    auditRepository = null,
    principalFactory = organizationId => ({
      userId: "notification-worker",
      organizationId,
      permissions: ["event:dispatch", "notification:dispatch", "notification:create"]
    }),
    now = () => new Date(),
    logger = console,
    batchSize = 10,
    leaseMs = 30000,
    pollIntervalMs = 1000,
    maxAttempts = 3,
    providerUnavailableDelayMs = 60000,
    backoff = attemptNumber => Math.min(30000, 1000 * (2 ** Math.max(0, attemptNumber - 1)))
  } = {}) {
    if (!transaction || !outboxRepository || !eventRepository || !notificationEventProcessor || !notificationRepository || !deliveryAttemptRepository) {
      throw new Error("worker persistence services are required");
    }
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("batchSize must be a positive integer");
    if (!Number.isInteger(leaseMs) || leaseMs < 1) throw new Error("leaseMs must be a positive integer");
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 1) throw new Error("pollIntervalMs must be a positive integer");
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error("maxAttempts must be a positive integer");
    if (!Number.isInteger(providerUnavailableDelayMs) || providerUnavailableDelayMs < 1000) throw new Error("providerUnavailableDelayMs must be at least 1000ms");
    if (typeof backoff !== "function") throw new Error("backoff must be a function");

    this.transaction = transaction;
    this.outboxRepository = outboxRepository;
    this.eventRepository = eventRepository;
    this.notificationEventProcessor = notificationEventProcessor;
    this.notificationRepository = notificationRepository;
    this.deliveryAttemptRepository = deliveryAttemptRepository;
    this.providerRegistry = providerRegistry;
    this.recipientRepository = recipientRepository;
    this.recipientAuthorizer = NotificationEventProcessor.createRecipientAuthorizer({ recipientRepository, customAuthorizer: recipientAuthorizer });
    this.auditRepository = auditRepository;
    this.principalFactory = principalFactory;
    this.now = now;
    this.logger = logger;
    this.batchSize = batchSize;
    this.leaseMs = leaseMs;
    this.pollIntervalMs = pollIntervalMs;
    this.maxAttempts = maxAttempts;
    this.providerUnavailableDelayMs = providerUnavailableDelayMs;
    this.backoff = backoff;
    this.running = false;
    this.timer = null;
    this.activeTick = null;
  }

  async processOrganization(organizationId) {
    if (!organizationId) throw new Error("organizationId is required");
    const principal = this.principalFactory(organizationId);
    this.#requireWorkerPrincipal(principal, organizationId, [
      "event:dispatch", "notification:dispatch", "notification:create"
    ]);
    const now = this.now();

    const stale = await this.transaction(principal, "notification.worker.recover-events", db =>
      this.outboxRepository.recoverStale({ principal, now, maxAttempts: this.maxAttempts, db })
    );
    if (stale.length) this.logger.warn?.("Recovered stale notification event leases", { organizationId, count: stale.length });

    const claimed = await this.transaction(principal, "notification.worker.claim-events", db =>
      this.outboxRepository.claimBatch({ principal, limit: this.batchSize, now, leaseMs: this.leaseMs, maxAttempts: this.maxAttempts, db })
    );

    const results = [];
    for (const entry of claimed) {
      try {
        const event = await this.transaction(principal, "notification.worker.event-read", db =>
          this.eventRepository.get({ principal, eventId: entry.eventId, db })
        );
        if (!event) throw this.#classifiedError(FAILURE_CLASSES.PERMANENT, "Domain event not found");

        const processed = await this.notificationEventProcessor.process({ principal, event });

        await this.transaction(principal, "notification.worker.publish-event", db =>
          this.outboxRepository.markPublished({
            principal,
            outboxId: entry.id,
            expectedLockedAt: entry.lockedAt,
            publishedAt: this.now(),
            db
          })
        );

        results.push({ outboxId: entry.id, status: "published", processed });
      } catch (error) {
        results.push({
          outboxId: entry.id,
          status: await this.#handleEventFailure(principal, entry, error)
        });
      }
    }
    return results;
  }

  async processDeliveryAttempts(organizationId) {
    if (!organizationId) throw new Error("organizationId is required");
    const principal = this.principalFactory(organizationId);
    this.#requireWorkerPrincipal(principal, organizationId, ["notification:dispatch"]);
    const now = this.now();

    const stale = await this.transaction(principal, "notification.worker.recover-delivery", db =>
      this.deliveryAttemptRepository.recoverStale({ principal, now, db })
    );
    if (stale.length) this.logger.warn?.("Recovered stale notification delivery leases", { organizationId, count: stale.length });

    const claimed = await this.transaction(principal, "notification.worker.claim-delivery", db =>
      this.deliveryAttemptRepository.claimBatch({
        principal,
        limit: this.batchSize,
        now,
        leaseMs: this.leaseMs,
        db
      })
    );

    const results = [];
    for (const attempt of claimed) {
      results.push(await this.#deliverAttempt(principal, attempt));
    }
    return results;
  }

  async tick(organizationIds = []) {
    const ids = Array.from(new Set(organizationIds.filter(Boolean)));
    const output = [];
    for (const organizationId of ids) {
      output.push({
        organizationId,
        events: await this.processOrganization(organizationId),
        deliveries: await this.processDeliveryAttempts(organizationId)
      });
    }
    return output;
  }

  start(organizationIds = []) {
    if (this.running) return;
    this.running = true;
    const run = async () => {
      if (!this.running) return;
      this.activeTick = this.tick(organizationIds).catch(error => {
        this.logger.error?.("Notification worker tick failed", error);
      });
      try {
        await this.activeTick;
      } finally {
        this.activeTick = null;
        if (this.running) this.timer = setTimeout(run, this.pollIntervalMs);
      }
    };
    this.timer = setTimeout(run, 0);
  }

  async stop() {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.activeTick) await this.activeTick;
  }

  async #deliverAttempt(principal, attempt) {
    const provider = this.providerRegistry[attempt.channel]?.[attempt.provider || "default"];
    if (!provider || typeof provider.send !== "function") {
      return this.#deferUnconfiguredProvider(principal, attempt);
    }

    const notification = await this.transaction(principal, "notification.worker.notification-read", db =>
      this.notificationRepository.get({ principal, notificationId: attempt.notificationId, db })
    );
    if (!notification) {
      return this.#failDelivery(principal, attempt, FAILURE_CLASSES.PERMANENT, "NOTIFICATION_NOT_FOUND", "Notification not found");
    }

    const authorized = await this.transaction(principal, "notification.delivery.recipient-authorize", db =>
      this.recipientAuthorizer({
        principal,
        recipient: { recipientType: notification.recipientType, recipientId: notification.recipientId },
        notification,
        recipientRepository: this.recipientRepository,
        db
      })
    );
    if (!authorized) {
      await this.transaction(principal, "notification.delivery.recipient-suppressed", async db => {
        await this.deliveryAttemptRepository.updateStatus({
          principal,
          deliveryAttemptId: attempt.id,
          status: "suppressed",
          expectedLockedAt: attempt.lockedAt,
          fields: {
            errorCode: "RECIPIENT_NOT_AUTHORIZED",
            errorMessage: "Recipient is no longer authorized for this organization"
          },
          db
        });
        if (this.auditRepository) await this.auditRepository.create({
          principal,
          event: {
            id: "notification-recipient-suppressed:" + attempt.id,
            organizationId: principal.organizationId,
            action: "notification.delivery.suppressed",
            entityType: "notification_delivery_attempt",
            entityId: attempt.id,
            newValue: { reason: "recipient_not_authorized", recipientType: notification.recipientType },
            source: "application"
          },
          db
        });
      });
      return { deliveryAttemptId: attempt.id, status: "suppressed", reason: "recipient_not_authorized" };
    }

    try {
      const result = await provider.send({
        id: randomUUID(),
        organizationId: notification.organizationId,
        notificationId: notification.id,
        deliveryAttemptId: attempt.id,
        channel: attempt.channel,
        provider: attempt.provider,
        recipientId: notification.recipientId,
        recipientType: notification.recipientType,
        subject: notification.title,
        body: notification.message,
        idempotencyKey: attempt.idempotencyKey
      });

      if (result?.status === "suppressed") {
        await this.transaction(principal, "notification.delivery.suppressed", async db => {
          await this.deliveryAttemptRepository.updateStatus({
            principal,
            deliveryAttemptId: attempt.id,
            status: "suppressed",
            expectedLockedAt: attempt.lockedAt,
            fields: {
              errorCode: result.errorCode || "SUPPRESSED",
              errorMessage: result.errorMessage || null,
              metadata: result.metadata || {}
            },
            db
          });
          if (this.auditRepository) await this.auditRepository.create({
            principal,
            event: {
              id: "notification-provider-suppressed:" + attempt.id,
              organizationId: principal.organizationId,
              action: "notification.delivery.suppressed",
              entityType: "notification_delivery_attempt",
              entityId: attempt.id,
              newValue: { reason: "provider_suppressed", errorCode: result.errorCode || "SUPPRESSED", metadata: result.metadata || {} },
              source: "application"
            },
            db
          });
        });
        return { deliveryAttemptId: attempt.id, status: "suppressed" };
      }

      if (result?.status !== "success") {
        return this.#failDelivery(
          principal,
          attempt,
          result?.failureClass || FAILURE_CLASSES.PERMANENT,
          result?.errorCode || "PROVIDER_REJECTED",
          result?.errorMessage || "Provider rejected delivery",
          result?.metadata || {}
        );
      }

      await this.transaction(principal, "notification.delivery.delivered", db =>
        this.deliveryAttemptRepository.updateStatus({
          principal,
          deliveryAttemptId: attempt.id,
          status: "delivered",
          expectedLockedAt: attempt.lockedAt,
          fields: {
            providerMessageId: result.providerMessageId || null,
            metadata: result.metadata || {}
          },
          db
        })
      );

      return { deliveryAttemptId: attempt.id, status: "delivered" };
    } catch (error) {
      if (error.code === "DELIVERY_LEASE_LOST") return { deliveryAttemptId: attempt.id, status: "lease_lost" };
      return this.#failDelivery(
        principal,
        attempt,
        FAILURE_CLASSES.RETRYABLE,
        "PROVIDER_ERROR",
        error.message || "Provider error"
      );
    }
  }

  async #deferUnconfiguredProvider(principal, attempt) {
    const availableAt = new Date(this.now().getTime() + this.providerUnavailableDelayMs);
    await this.transaction(principal, "notification.delivery.provider-unavailable", db =>
      this.deliveryAttemptRepository.updateStatus({
        principal,
        deliveryAttemptId: attempt.id,
        status: "pending",
        expectedLockedAt: attempt.lockedAt,
        fields: {
          errorCode: "DELIVERY_PROVIDER_UNAVAILABLE",
          errorMessage: "No configured delivery provider",
          availableAt,
          lockedAt: null
        },
        db
      })
    );
    return { deliveryAttemptId: attempt.id, status: "provider_unavailable", availableAt };
  }

  async #failDelivery(principal, attempt, failureClass, errorCode, errorMessage, metadata = {}) {
    const retryable = failureClass === FAILURE_CLASSES.RETRYABLE && attempt.attemptNumber < attempt.maxAttempts;
    const delayMs = retryable ? Math.max(0, Number(this.backoff(attempt.attemptNumber)) || 0) : 0;
    const availableAt = new Date(this.now().getTime() + delayMs);

    let outcome;
    try {
      outcome = await this.transaction(principal, "notification.delivery.failed", async db => {
        const failed = await this.deliveryAttemptRepository.updateStatus({
          principal,
          deliveryAttemptId: attempt.id,
          status: "failed",
          expectedLockedAt: attempt.lockedAt,
          fields: { errorCode, errorMessage, metadata: { ...metadata, failureClass } },
          db
        });
        if (!retryable) return { failed, retry: null };
        const retry = await this.deliveryAttemptRepository.createRetry({
          principal,
          failedAttemptId: attempt.id,
          availableAt,
          errorCode,
          errorMessage,
          metadata: { failureClass },
          db
        });
        return { failed, retry };
      });
    } catch (error) {
      if (error.code === "DELIVERY_LEASE_LOST") return { deliveryAttemptId: attempt.id, status: "lease_lost" };
      throw error;
    }

    if (!outcome.retry) {
      return {
        deliveryAttemptId: attempt.id,
        status: "failed",
        terminal: true,
        failureClass
      };
    }

    return {
      deliveryAttemptId: attempt.id,
      retryAttemptId: outcome.retry.id,
      status: "retry_scheduled",
      availableAt
    };
  }

  async #handleEventFailure(principal, entry, error) {
    const attemptNumber = entry.attempts || 1;
    const failureClass = error.failureClass || FAILURE_CLASSES.RETRYABLE;
    const errorMessage = error.message || "Notification processing failed";
    const retryable = failureClass === FAILURE_CLASSES.RETRYABLE && attemptNumber < this.maxAttempts;

    try {
      await this.transaction(principal, "notification.worker.event-failed", db =>
      this.outboxRepository.markFailed({
        principal,
        outboxId: entry.id,
        expectedLockedAt: entry.lockedAt,
        error: errorMessage,
        availableAt: retryable
          ? new Date(this.now().getTime() + Math.max(0, Number(this.backoff(attemptNumber)) || 0))
          : this.now(),
        terminal: !retryable,
        db
      })
      );
    } catch (markError) {
      if (markError.code === "OUTBOX_LEASE_LOST") return "lease_lost";
      throw markError;
    }

    return retryable ? "retry_scheduled" : "dead_letter";
  }

  #requireWorkerPrincipal(principal, organizationId, requiredPermissions) {
    if (!principal?.userId || !principal?.organizationId) {
      throw new Error("Trusted principal is required");
    }
    if (
      principal.organizationId !== organizationId ||
      !Array.isArray(principal.permissions) ||
      requiredPermissions.some(permission => !principal.permissions.includes(permission))
    ) {
      throw new Error("Not authorized");
    }
  }

  #classifiedError(failureClass, message) {
    const error = new Error(message);
    error.failureClass = failureClass;
    return error;
  }
}

module.exports = { NotificationDeliveryWorker, FAILURE_CLASSES };
