const SEVERITIES = Object.freeze(["critical", "important", "warning", "information", "success"]);
const CHANNELS = Object.freeze(["in_app", "email", "sms"]);
const STATUSES = Object.freeze(["unread", "read", "acknowledged", "dismissed", "expired", "queued"]);

class Notification {
  constructor({
    id, organizationId, recipientId, recipientType = "user", channel = "in_app", ruleId = null,
    required = false, severity = "information", title, message, type = "system", icon = null, color = null,
    relatedEntityType = null, relatedEntityId = null, sourceEventId = null, sourceEventType = null,
    deliveryKey = null, templateId = null, templateVersion = null, metadata = {}, status = null,
    requiresAcknowledgement = false, createdAt = new Date(), acknowledgedAt = null, dismissedAt = null, expiresAt = null
  }) {
    if (!id) throw new Error("id is required");
    if (!organizationId) throw new Error("organizationId is required");
    if (!recipientId) throw new Error("recipientId is required");
    if (typeof recipientType !== "string" || !recipientType.trim()) throw new Error("recipientType is required");
    if (!CHANNELS.includes(channel)) throw new Error("Invalid notification channel");
    if (!title) throw new Error("title is required");
    if (!message) throw new Error("message is required");
    if (!SEVERITIES.includes(severity)) throw new Error("Invalid notification severity");
    const normalizedStatus = status || (channel === "in_app" ? "unread" : "queued");
    if (!STATUSES.includes(normalizedStatus)) throw new Error("Invalid notification status");
    if (channel === "in_app" && recipientType !== "user") throw new Error("In-app notifications must target a User");
    if (channel === "in_app" && normalizedStatus === "queued") throw new Error("In-app notifications use inbox lifecycle statuses");
    if (channel !== "in_app" && normalizedStatus !== "queued") throw new Error("External communications use queued status; delivery state belongs to attempts");
    if (channel !== "in_app" && requiresAcknowledgement) throw new Error("Only in-app notifications can require recipient acknowledgement");
    if (templateVersion !== null && (!Number.isInteger(templateVersion) || templateVersion < 1)) throw new Error("Invalid notification template version");
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new Error("metadata must be an object");

    this.id = id;
    this.organizationId = organizationId;
    this.recipientId = recipientId;
    this.recipientType = recipientType.trim();
    this.channel = channel;
    this.ruleId = ruleId;
    this.required = Boolean(required);
    this.severity = severity;
    this.title = title;
    this.message = message;
    this.type = type;
    this.icon = icon;
    this.color = color;
    this.relatedEntityType = relatedEntityType;
    this.relatedEntityId = relatedEntityId;
    this.sourceEventId = sourceEventId;
    this.sourceEventType = sourceEventType;
    this.deliveryKey = deliveryKey;
    this.templateId = templateId;
    this.templateVersion = templateVersion;
    this.metadata = structuredClone(metadata);
    this.status = normalizedStatus;
    this.requiresAcknowledgement = Boolean(requiresAcknowledgement);
    this.createdAt = createdAt;
    this.acknowledgedAt = acknowledgedAt;
    this.dismissedAt = dismissedAt;
    this.expiresAt = expiresAt;
  }

  #requireInboxNotification() {
    if (this.channel !== "in_app" || this.recipientType !== "user") {
      throw new Error("Only User in-app notifications support inbox lifecycle actions");
    }
  }

  markRead() {
    this.#requireInboxNotification();
    if (this.status === "unread") this.status = "read";
    return this;
  }

  acknowledge(at = new Date()) {
    this.#requireInboxNotification();
    if (!this.requiresAcknowledgement) throw new Error("Notification does not require acknowledgement");
    this.status = "acknowledged";
    this.acknowledgedAt = at;
    return this;
  }

  dismiss(at = new Date()) {
    this.#requireInboxNotification();
    this.status = "dismissed";
    this.dismissedAt = at;
    return this;
  }

  isExpired(at = new Date()) {
    return Boolean(this.expiresAt && new Date(this.expiresAt) <= at);
  }
}

module.exports = { Notification, SEVERITIES, CHANNELS, STATUSES };
