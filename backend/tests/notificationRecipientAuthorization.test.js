const test = require("node:test");
const assert = require("node:assert/strict");
const { Notification } = require("../src/models/notification");
const { NotificationService } = require("../src/services/notificationService");
const { NotificationTemplate } = require("../src/models/notificationTemplate");
const { NotificationRule } = require("../src/models/notificationRule");
const { NotificationEventProcessor } = require("../src/services/notificationEventProcessor");

const organizationId = "org-recipient-auth";
const principal = { userId: "dispatcher", organizationId, permissions: ["notification:dispatch", "notification:create"] };
const event = { id: "event-1", organizationId, eventType: "appointment.updated", entityType: "appointment", entityId: "appointment-1", payload: { recipientId: "recipient-1" } };
const template = new NotificationTemplate({ id: "email-template", organizationId, name: "Appointment update", channel: "email", body: "Appointment updated", status: "published" });

function processor({ recipientType, isActiveMember = async () => true, recipientAuthorizer = null }) {
  const notificationStore = new Map();
  const transaction = async (_principal, _action, work) => work({ transaction: true });
  const service = new NotificationService({ notificationStore, transaction });
  const rule = new NotificationRule({
    id: "rule-1", organizationId, name: "Appointment update", eventType: event.eventType,
    recipientRules: [{ type: "event_payload", path: "recipientId", recipientType }],
    templateIds: [template.id], allowedChannels: ["email"], status: "published", enabled: true
  });
  const instance = new NotificationEventProcessor({
    ruleStore: new Map([[rule.id, rule]]), templateStore: new Map([[template.id, template]]),
    notificationService: service,
    deliveryAttemptRepository: { create: async () => ({}) },
    transaction,
    recipientRepository: { isActiveMember },
    recipientAuthorizer,
    recipientResolver: async recipientRule => ({ recipientType: recipientRule.recipientType, recipientId: "recipient-1" })
  });
  return { instance, notificationStore };
}

test("non-User recipients fail closed without a domain-specific authorization policy", async () => {
  const { instance, notificationStore } = processor({ recipientType: "person" });
  await assert.rejects(() => instance.process({ principal, event }), /not authorized for this organization/i);
  assert.equal(notificationStore.size, 0);
});

test("custom authorization cannot bypass active User organization membership", async () => {
  const { instance, notificationStore } = processor({
    recipientType: "user",
    isActiveMember: async () => false,
    recipientAuthorizer: async () => true
  });
  await assert.rejects(() => instance.process({ principal, event }), /not authorized for this organization/i);
  assert.equal(notificationStore.size, 0);
});

test("authorized Person recipients remain typed on external communication records", async () => {
  const { instance, notificationStore } = processor({
    recipientType: "person",
    recipientAuthorizer: async ({ recipient }) => recipient.recipientType === "person" && recipient.recipientId === "recipient-1"
  });
  const [result] = await instance.process({ principal, event });
  assert.equal(result.status, "queued");
  const [notification] = [...notificationStore.values()];
  assert.equal(notification.recipientType, "person");
  assert.equal(notification.channel, "email");
  assert.equal(notification.status, "queued");
});

test("only User in-app notifications support inbox actions", () => {
  const external = new Notification({
    id: "external", organizationId, recipientId: "person-1", recipientType: "person", channel: "email",
    status: "queued", title: "External", message: "Email", required: true
  });
  assert.equal(external.required, true);
  assert.throws(() => external.markRead(), /Only User in-app notifications/);
  assert.throws(() => new Notification({
    id: "external-ack", organizationId, recipientId: "person-1", recipientType: "person", channel: "email",
    status: "queued", title: "External", message: "Email", requiresAcknowledgement: true
  }), /Only in-app notifications/);
  const inbox = new Notification({
    id: "inbox", organizationId, recipientId: "user-1", recipientType: "user", channel: "in_app",
    title: "Inbox", message: "Notice", required: true, requiresAcknowledgement: false
  });
  assert.throws(() => inbox.acknowledge(), /does not require acknowledgement/);
});
