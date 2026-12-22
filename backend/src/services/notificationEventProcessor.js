const crypto = require("node:crypto");
const { Notification } = require("../models/notification");

const SUPPORTED_RECIPIENT_RULES = Object.freeze(["actor", "event_payload", "static_user"]);

class NotificationEventProcessor {
  constructor({
    ruleStore = new Map(),
    templateStore = new Map(),
    notificationService,
    recipientResolver = NotificationEventProcessor.defaultRecipientResolver,
    deliverySink = null,
    authorize = NotificationEventProcessor.defaultAuthorize,
    deliveryAttemptRepository = null,
    configurationService = null,
    transaction = null,
    durableConfiguration = false,
    recipientRepository = null,
    recipientAuthorizer = null,
    maxDeliveryAttempts = 3
  } = {}) {
    if (!notificationService) throw new Error("notificationService is required");
    if (deliveryAttemptRepository && (!notificationService.transaction || !transaction || !recipientRepository)) {
      throw new Error("Durable delivery processing requires notification transaction, processor transaction, and active-membership repository");
    }
    if (durableConfiguration && (!configurationService || !transaction || !deliveryAttemptRepository || !recipientRepository)) {
      throw new Error("Durable configuration processing requires configurationService, transaction, delivery-attempt repository, and active-membership repository");
    }
    if (!Number.isInteger(maxDeliveryAttempts) || maxDeliveryAttempts < 1) throw new Error("maxDeliveryAttempts must be a positive integer");
    this.ruleStore = ruleStore;
    this.templateStore = templateStore;
    this.notificationService = notificationService;
    this.recipientResolver = recipientResolver;
    this.deliverySink = deliverySink;
    this.authorize = authorize;
    this.deliveryAttemptRepository = deliveryAttemptRepository;
    this.configurationService = configurationService;
    this.transaction = transaction;
    this.durableConfiguration = durableConfiguration;
    this.recipientRepository = recipientRepository;
    this.hasCustomRecipientAuthorizer = Boolean(recipientAuthorizer);
    this.recipientAuthorizer = NotificationEventProcessor.createRecipientAuthorizer({ recipientRepository, customAuthorizer: recipientAuthorizer });
    this.maxDeliveryAttempts = maxDeliveryAttempts;
  }

  process(args = {}) {
    if (this.durableConfiguration) return this.#processDurable(args);
    return this.deliveryAttemptRepository ? this.#processAsync(args) : this.#processMemory(args);
  }

  #processMemory({ principal, event } = {}) {
    this.#requirePrincipal(principal);
    this.#validateEvent(principal, event);
    if (this.recipientRepository || this.hasCustomRecipientAuthorizer) {
      throw new Error("Recipient authorization requires durable notification processing");
    }
    const rules = [...this.ruleStore.values()]
      .filter(rule => rule.organizationId === event.organizationId && rule.eventType === event.eventType)
      .filter(rule => rule.status === "published" && rule.enabled)
      .filter(rule => this.#matchesConditions(rule.conditions, event));
    const results = [];
    for (const rule of rules) {
      const recipients = this.#resolveRecipientsSync(rule, event, { principal });
      if (!recipients.length) throw this.#permanentError("No recipientId or typed recipient reference could be resolved for the rule");
      for (const recipient of recipients) {
        if (recipient.recipientType !== "user") throw new Error("Non-User recipients require durable notification processing and domain authorization");
        for (const template of this.#resolveMemoryTemplates(rule, event.organizationId)) {
          if (template.channel !== "in_app") throw new Error("External communication requires durable notification processing");
          results.push(this.#processOneMemory({ principal, event, rule, template, recipient }));
        }
      }
    }
    return results;
  }

  async #processAsync({ principal, event } = {}) {
    this.#requirePrincipal(principal);
    this.#validateEvent(principal, event);
    if ((this.recipientRepository || this.hasCustomRecipientAuthorizer) && !this.transaction) {
      throw new Error("A transaction is required for durable recipient authorization");
    }
    const rules = [...this.ruleStore.values()]
      .filter(rule => rule.organizationId === event.organizationId && rule.eventType === event.eventType)
      .filter(rule => rule.status === "published" && rule.enabled)
      .filter(rule => this.#matchesConditions(rule.conditions, event));
    const results = [];
    for (const rule of rules) {
      const recipients = await this.#resolveAndAuthorize(rule, event, principal);
      if (!recipients.length) throw this.#permanentError("No recipientId or typed recipient reference could be resolved for the rule");
      const templates = (rule.templateRefs || (rule.templateIds || []).map(templateId => ({ templateId, version: null })))
        .map(ref => this.templateStore.get(ref.templateId + ":" + (ref.version ?? "")) || this.templateStore.get(ref.templateId))
        .filter(template => template && template.organizationId === event.organizationId && template.status === "published");
      for (const recipient of recipients) {
        for (const template of templates) {
          if (!rule.allowedChannels.includes(template.channel)) throw new Error("Published notification rule references a template on a disallowed channel");
          results.push(await this.#processOneDurable({ principal, event, rule, template, recipient }));
        }
      }
    }
    return results;
  }

  async #processDurable({ principal, event } = {}) {
    this.#requirePrincipal(principal);
    this.#validateEvent(principal, event);
    if ((this.recipientRepository || this.hasCustomRecipientAuthorizer) && !this.transaction) {
      throw new Error("A transaction is required for durable recipient authorization");
    }
    const snapshot = await this.transaction(principal, "notification.configuration.dispatch.snapshot", async db => {
      const rules = await this.configurationService.ruleRepository.list({ principal, publishedOnly: true, db });
      const matching = rules.filter(rule => rule.eventType === event.eventType && rule.enabled && this.#matchesConditions(rule.conditions, event));
      const byRule = [];
      for (const rule of matching) {
        const templates = [];
        for (const ref of rule.templateRefs) {
          const template = await this.configurationService.templateRepository.getVersion({ principal, templateId: ref.templateId, version: ref.version, db });
          if (!template || template.status !== "published") throw this.#permanentError("Published notification rule references an unavailable template version");
          if (!rule.allowedChannels.includes(template.channel)) throw this.#permanentError("Published notification rule references a template on a disallowed channel");
          templates.push(template);
        }
        byRule.push({ rule, templates });
      }
      return byRule;
    });

    const results = [];
    for (const { rule, templates } of snapshot) {
      const recipients = await this.#resolveAndAuthorize(rule, event, principal);
      if (!recipients.length) throw this.#permanentError("No recipientId or typed recipient reference could be resolved for the rule");
      for (const recipient of recipients) {
        for (const template of templates) {
          results.push(await this.#processOneDurable({ principal, event, rule, template, recipient }));
        }
      }
    }
    return results;
  }

  #resolveMemoryTemplates(rule, organizationId) {
    const refs = rule.templateRefs || (rule.templateIds || []).map(templateId => ({ templateId, version: null }));
    return refs.map(ref => this.templateStore.get(ref.templateId + ":" + (ref.version ?? "")) || this.templateStore.get(ref.templateId)).map(template => {
      if (!template || template.organizationId !== organizationId || template.status !== "published") {
        throw new Error("Published notification rule references an unavailable or invalid template version");
      }
      if (!rule.allowedChannels.includes(template.channel)) throw new Error("Published notification rule references a template on a disallowed channel");
      return template;
    });
  }

  #processOneMemory({ principal, event, rule, template, recipient }) {
    const rendered = this.#renderTemplate(template, event);
    const deliveryKey = this.#deliveryKey(event, rule, template, recipient);
    const result = { id: crypto.randomUUID(), ruleId: rule.id, eventId: event.id, recipientId: recipient.recipientId,
      recipientType: recipient.recipientType, deliveryKey, channel: template.channel, status: "queued", templateId: template.id, templateVersion: template.version };
    if (template.channel === "in_app") {
      if (recipient.recipientType !== "user") throw new Error("In-app notifications must target a User");
      const outcome = this.notificationService.createWithResult({
        principal, id: result.id, organizationId: event.organizationId, recipientId: recipient.recipientId,
        recipientType: recipient.recipientType, channel: template.channel, ruleId: rule.id, required: rule.required,
        severity: this.#severity(rule), title: rendered.subject || template.name, message: rendered.body, type: "event",
        relatedEntityType: event.entityType, relatedEntityId: event.entityId, sourceEventId: event.id, sourceEventType: event.eventType,
        deliveryKey, templateId: template.id, templateVersion: template.version,
        requiresAcknowledgement: template.channel === "in_app" && Boolean(rule.requiresAcknowledgement)
      });
      result.status = outcome.created ? "created" : "deduplicated";
      result.notificationId = outcome.notification.id;
    } else if (this.deliverySink) {
      this.deliverySink({ ...result, organizationId: event.organizationId, subject: rendered.subject, body: rendered.body, event });
      result.status = "handed_off";
    } else result.status = "delivery_pending";
    return result;
  }

  async #processOneDurable({ principal, event, rule, template, recipient }) {
    const rendered = this.#renderTemplate(template, event);
    const deliveryKey = this.#deliveryKey(event, rule, template, recipient);
    const notificationId = crypto.randomUUID();
    const createdAt = new Date();
    const status = template.channel === "in_app" ? "unread" : "queued";
    const outcome = await this.notificationService.transaction(principal, "notification.dispatch.create", async db => {
      const authorized = await this.recipientAuthorizer({
        principal, recipient, event, rule, recipientRepository: this.recipientRepository, db
      });
      if (!authorized) throw this.#permanentError("Notification recipient is not authorized for this organization");
      const created = await this.notificationService.createWithResult({
        principal, id: notificationId, organizationId: event.organizationId,
        recipientId: recipient.recipientId, recipientType: recipient.recipientType, channel: template.channel,
        ruleId: rule.id, required: Boolean(rule.required), severity: this.#severity(rule),
        title: rendered.subject || template.name, message: rendered.body, type: "event",
        relatedEntityType: event.entityType, relatedEntityId: event.entityId,
        sourceEventId: event.id, sourceEventType: event.eventType, deliveryKey,
        templateId: template.id, templateVersion: template.version,
        requiresAcknowledgement: template.channel === "in_app" && Boolean(rule.requiresAcknowledgement), status, createdAt, db
      });
      if (created.created && this.deliveryAttemptRepository) {
        const inApp = template.channel === "in_app";
        await this.deliveryAttemptRepository.create({
          principal,
          attempt: {
            id: notificationId + ":" + template.channel + ":1",
            notificationId: created.notification.id,
            channel: template.channel,
            provider: inApp ? "internal" : null,
            status: inApp ? "delivered" : "pending",
            attemptNumber: 1,
            idempotencyKey: deliveryKey + ":attempt:1",
            requestedAt: created.notification.createdAt,
            deliveredAt: inApp ? created.notification.createdAt : null,
            maxAttempts: inApp ? 1 : this.maxDeliveryAttempts
          },
          db
        });
      }
      return created;
    });
    return {
      id: notificationId, ruleId: rule.id, eventId: event.id, recipientId: recipient.recipientId,
      recipientType: recipient.recipientType, deliveryKey, channel: template.channel,
      status: outcome.created ? (template.channel === "in_app" ? "created" : "queued") : "deduplicated",
      notificationId: outcome.notification.id, templateId: template.id, templateVersion: template.version
    };
  }

  async #resolveAndAuthorize(rule, event, principal) {
    const resolve = async db => {
      const recipients = await this.#resolveRecipients(rule, event, { principal, db });
      if (!recipients.length || (!this.recipientRepository && !this.hasCustomRecipientAuthorizer)) return recipients;
      for (const recipient of recipients) {
        const authorized = await this.recipientAuthorizer({ principal, recipient, event, rule, recipientRepository: this.recipientRepository, db });
        if (!authorized) throw this.#permanentError("Notification recipient is not authorized for this organization");
      }
      return recipients;
    };
    if (this.transaction) return this.transaction(principal, "notification.recipient.resolve-and-authorize", resolve);
    if (this.recipientRepository || this.hasCustomRecipientAuthorizer) throw new Error("A transaction is required for durable recipient authorization");
    return this.#resolveRecipientsSync(rule, event, { principal });
  }

  #resolveRecipientsSync(rule, event, context = {}) {
    const recipients = new Map();
    for (const recipientRule of rule.recipientRules) {
      const value = this.recipientResolver(recipientRule, event, { ...context, rule, organizationId: event.organizationId, db: null });
      if (value && typeof value.then === "function") throw new Error("Asynchronous recipient resolvers require durable notification processing");
      this.#addResolvedRecipients(recipients, value, recipientRule);
    }
    return [...recipients.values()];
  }

  async #resolveRecipients(rule, event, context = {}) {
    const recipients = new Map();
    for (const recipientRule of rule.recipientRules) {
      const value = this.recipientResolver(recipientRule, event, { ...context, rule, organizationId: event.organizationId });
      if (value && typeof value.then === "function" && !context.db) throw new Error("Asynchronous recipient resolvers require an organization-scoped transaction");
      this.#addResolvedRecipients(recipients, await value, recipientRule);
    }
    return [...recipients.values()];
  }

  #addResolvedRecipients(recipients, resolved, recipientRule) {
    for (const value of Array.isArray(resolved) ? resolved : [resolved]) {
      if (value === null || value === undefined || value === "") continue;
      const recipient = typeof value === "string"
        ? { recipientType: recipientRule?.recipientType || "user", recipientId: value }
        : { recipientType: value.recipientType || recipientRule?.recipientType || "user", recipientId: value.recipientId || value.id };
      if (typeof recipient.recipientType !== "string" || !recipient.recipientType.trim() || typeof recipient.recipientId !== "string" || !recipient.recipientId.trim()) {
        throw new Error("Recipient references require recipientType and recipientId");
      }
      recipients.set(`${recipient.recipientType}:${recipient.recipientId}`, Object.freeze({ recipientType: recipient.recipientType.trim(), recipientId: recipient.recipientId.trim() }));
    }
  }

  #deliveryKey(event, rule, template, recipient) {
    return [event.id, rule.id, template.id, recipient.recipientType, recipient.recipientId].join(":");
  }

  #renderTemplate(template, event) {
    const variables = new Set(template.variables);
    const context = { eventId: event.id, eventType: event.eventType, entityType: event.entityType, entityId: event.entityId,
      source: event.source, occurredAt: event.occurredAt, actorUserId: event.actorUserId, ...event.payload };
    const render = value => String(value).replace(/{{\s*([A-Za-z0-9_.-]+)\s*}}/g, (match, name) => {
      if (!variables.has(name)) return match;
      const resolved = NotificationEventProcessor.getPath(context, name);
      return resolved === undefined || resolved === null ? "" : String(resolved);
    });
    return { subject: template.subject ? render(template.subject) : null, body: render(template.body) };
  }

  #matchesConditions(conditions, event) {
    return Object.entries(conditions || {}).every(([path, expected]) => NotificationEventProcessor.getPath({ ...event, ...event.payload }, path) === expected);
  }

  #validateEvent(principal, event) {
    if (!event?.id || !event.organizationId || !event.eventType) throw new Error("Domain event is required");
    if (event.organizationId !== principal.organizationId) throw new Error("Not authorized");
    this.#authorize(principal, principal.organizationId);
  }

  #authorize(principal, organizationId) {
    if (!this.authorize(principal, organizationId)) throw new Error("Not authorized");
  }

  #permanentError(message) {
    const error = new Error(message);
    error.failureClass = "permanent";
    return error;
  }

  #requirePrincipal(principal) {
    if (!principal?.userId || !principal?.organizationId) throw new Error("Trusted principal is required");
  }

  #severity(rule) {
    return rule.priority === "critical" ? "critical" : rule.priority === "high" ? "important" : "information";
  }

  static getPath(object, path) {
    return String(path).split(".").reduce((value, key) => value == null ? undefined : value[key], object);
  }

  static defaultRecipientResolver(rule, event) {
    if (!SUPPORTED_RECIPIENT_RULES.includes(rule?.type)) throw new Error("Unsupported recipient rule");
    if (rule.type === "actor") return event.actorUserId ? { recipientType: "user", recipientId: event.actorUserId } : null;
    if (rule.type === "event_payload") return NotificationEventProcessor.getPath(event.payload || {}, rule.path);
    if (rule.type === "static_user") return rule.userId ? { recipientType: "user", recipientId: rule.userId } : null;
  }

  static async defaultRecipientAuthorizer({ principal, recipient, recipientRepository, db } = {}) {
    if (!recipient || !recipient.recipientType || !recipient.recipientId) return false;
    if (recipient.recipientType === "user") {
      if (!recipientRepository?.isActiveMember) return false;
      return recipientRepository.isActiveMember({ principal, userId: recipient.recipientId, db });
    }
    return false;
  }

  static createRecipientAuthorizer({ recipientRepository, customAuthorizer } = {}) {
    return async args => {
      const recipient = args?.recipient;
      if (!recipient?.recipientType || !recipient.recipientId) return false;
      if (recipient.recipientType === "user") {
        const activeMember = await NotificationEventProcessor.defaultRecipientAuthorizer({ ...args, recipientRepository });
        if (!activeMember) return false;
        return customAuthorizer ? Boolean(await customAuthorizer(args)) : true;
      }
      return customAuthorizer ? Boolean(await customAuthorizer(args)) : false;
    };
  }

  static defaultAuthorize(principal, organizationId) {
    return principal.organizationId === organizationId && Array.isArray(principal.permissions) && principal.permissions.includes("notification:dispatch");
  }
}

module.exports = { NotificationEventProcessor, SUPPORTED_RECIPIENT_RULES };
