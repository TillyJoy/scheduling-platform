const assert = require("node:assert/strict");
const { DomainEvent } = require("../src/models/domainEvent");
const { NotificationService } = require("../src/services/notificationService");
const { NotificationEventProcessor } = require("../src/services/notificationEventProcessor");
const { NotificationTemplate } = require("../src/models/notificationTemplate");
const { NotificationRule } = require("../src/models/notificationRule");

const principal = {
  userId: "dispatcher-a",
  organizationId: "org-a",
  permissions: ["notification:dispatch", "notification:read"]
};

const notificationStore = new Map();
const auditStore = [];
const notificationService = new NotificationService({ notificationStore, auditStore });

const template = new NotificationTemplate({
  id: "template-1",
  organizationId: "org-a",
  name: "Status changed",
  channel: "in_app",
  subject: "Job {{newStatus}}",
  body: "Job {{entityId}} changed from {{previousStatus}} to {{newStatus}}.",
  variables: ["entityId", "previousStatus", "newStatus"],
  status: "published"
});

const rule = new NotificationRule({
  id: "rule-1",
  organizationId: "org-a",
  name: "Job status notification",
  eventType: "job.status.changed",
  recipientRules: [{ type: "event_payload", path: "recipientUserId" }],
  templateIds: ["template-1"],
  allowedChannels: ["in_app"],
  status: "published",
  enabled: true
});

const processor = new NotificationEventProcessor({
  ruleStore: new Map([[rule.id, rule]]),
  templateStore: new Map([[template.id, template]]),
  notificationService
});

const event = new DomainEvent({
  id: "event-1",
  organizationId: "org-a",
  eventType: "job.status.changed",
  entityType: "job",
  entityId: "job-1",
  actorUserId: "dispatcher-a",
  payload: { previousStatus: "new", newStatus: "ready", recipientUserId: "user-1" }
});

const results = processor.process({ principal, event });
assert.equal(results.length, 1);
assert.equal(results[0].status, "created");
assert.equal([...notificationStore.values()][0].recipientId, "user-1");
assert.equal([...notificationStore.values()][0].message, "Job job-1 changed from new to ready.");
assert.equal([...notificationStore.values()][0].sourceEventId, "event-1");
assert.equal([...notificationStore.values()][0].deliveryKey, "event-1:rule-1:template-1:user:user-1");
assert.equal([...notificationStore.values()][0].templateId, "template-1");
assert.equal([...notificationStore.values()][0].templateVersion, 1);

const replayResults = processor.process({ principal, event });
assert.equal(replayResults.length, 1);
assert.equal(replayResults[0].status, "deduplicated");
assert.equal(notificationStore.size, 1);

// Invalid published-rule dependencies fail deterministically instead of silently skipping work.
const invalidRule=new NotificationRule({...rule,id:"rule-invalid",templateRefs:[{templateId:"missing-template",version:4}],templateIds:undefined});
const invalidProcessor=new NotificationEventProcessor({
  ruleStore:new Map([[invalidRule.id,invalidRule]]),
  templateStore:new Map([[template.id,template]]),
  notificationService
});
assert.throws(()=>invalidProcessor.process({principal,event}),/unavailable or invalid template version/i);
const wrongChannelRule=new NotificationRule({...rule,id:"rule-wrong-channel",allowedChannels:["email"]});
const wrongChannelProcessor=new NotificationEventProcessor({
  ruleStore:new Map([[wrongChannelRule.id,wrongChannelRule]]),
  templateStore:new Map([[template.id,template]]),
  notificationService
});
assert.throws(()=>wrongChannelProcessor.process({principal,event}),/disallowed channel/i);

assert.equal(processor.process({
  principal,
  event: new DomainEvent({
    id: "event-2",
    organizationId: "org-a",
    eventType: "unmatched.event",
    entityType: "job",
    entityId: "job-2"
  })
}).length, 0);

assert.throws(
  () => processor.process({
    principal: { userId: "other", organizationId: "org-b", permissions: ["notification:dispatch"] },
    event
  }),
  /Not authorized/
);

assert.throws(
  () => processor.process({ principal, event: new DomainEvent({
    id: "event-3",
    organizationId: "org-a",
    eventType: "job.status.changed",
    entityType: "job",
    entityId: "job-3"
  }) }),
  /recipientId/
);

console.log("Notification event processor tests passed.");


// Durable communication records keep recipient type, channel, mandatory status, and acknowledgement separate.
const externalStore = new Map();
const externalAttempts = [];
const externalTransaction = async (_principal, _action, work) => work({ transaction: true });
const externalNotificationService = new NotificationService({
  notificationStore: externalStore,
  transaction: externalTransaction
});
const externalTemplate = new NotificationTemplate({
  id: "email-template", organizationId: "org-a", name: "Client update", channel: "email",
  subject: "Appointment update", body: "Your appointment has changed.", status: "published"
});
const externalRule = new NotificationRule({
  id: "email-rule", organizationId: "org-a", name: "Required client update", eventType: "appointment.rescheduled",
  recipientRules: [{ type: "event_payload", path: "recipientId", recipientType: "person" }],
  templateIds: [externalTemplate.id], allowedChannels: ["email"], required: true,
  requiresAcknowledgement: false, status: "published", enabled: true
});
const externalProcessor = new NotificationEventProcessor({
  ruleStore: new Map([[externalRule.id, externalRule]]),
  templateStore: new Map([[externalTemplate.id, externalTemplate]]),
  notificationService: externalNotificationService,
  deliveryAttemptRepository: { create: async ({ attempt }) => { externalAttempts.push(attempt); return attempt; } },
  transaction: externalTransaction,
  recipientRepository: {},
  recipientResolver: async (_rule, domainEvent, context) => {
    assert.ok(context.db);
    return { recipientType: "person", recipientId: domainEvent.payload.recipientId };
  },
  recipientAuthorizer: async ({ recipient }) => recipient.recipientType === "person" && recipient.recipientId === "person-1"
});
const externalEvent = new DomainEvent({
  id: "event-email-1", organizationId: "org-a", eventType: "appointment.rescheduled",
  entityType: "appointment", entityId: "appointment-1", payload: { recipientId: "person-1" }
});
externalProcessor.process({ principal, event: externalEvent }).then(results => {
  assert.equal(results[0].status, "queued");
  const communication = [...externalStore.values()][0];
  assert.equal(communication.recipientType, "person");
  assert.equal(communication.channel, "email");
  assert.equal(communication.status, "queued");
  assert.equal(communication.required, true);
  assert.equal(communication.requiresAcknowledgement, false);
  assert.equal(externalAttempts.length, 1);
  assert.equal(externalAttempts[0].channel, "email");
  assert.equal(externalAttempts[0].status, "pending");
}).catch(error => { console.error(error); process.exitCode = 1; });


assert.throws(() => new NotificationRule({
  id: "invalid-recipient-rule", organizationId: "org-a", name: "Invalid recipient", eventType: "test.event",
  recipientRules: ["appointment.participant"], templateIds: ["template-1"]
}), /typed objects/i);


assert.throws(() => new NotificationRule({
  id: "email-ack-rule", organizationId: "org-a", name: "Email acknowledgement", eventType: "test.event",
  recipientRules: [{ type: "static_user", userId: "user-1" }], templateIds: ["template-1"],
  allowedChannels: ["email"], requiresAcknowledgement: true
}), /need the in_app channel/i);
