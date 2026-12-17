const assert = require("node:assert/strict");
const { NotificationService } = require("../src/services/notificationService");

const principalA={userId:"user-a",organizationId:"org-a",permissions:["notification:create","notification:read","notification:acknowledge","notification:dismiss"]};
const principalB={userId:"user-b",organizationId:"org-b",permissions:["notification:create","notification:read","notification:acknowledge","notification:dismiss"]};
const intruder={userId:"user-c",organizationId:"org-a",permissions:["notification:read","notification:acknowledge","notification:dismiss"]};
const service=new NotificationService();

service.create({principal:principalA,id:"n1",organizationId:"org-a",recipientId:"user-a",severity:"critical",title:"Appointment changed",message:"The assigned resource can no longer attend.",sourceEventType:"appointment.resource_unavailable",requiresAcknowledgement:true});
service.create({principal:principalB,id:"n2",organizationId:"org-b",recipientId:"user-b",severity:"critical",title:"Other organization",message:"This must remain isolated."});

assert.equal(service.listForRecipient({principal:principalA}).length,1);
assert.equal(service.listForRecipient({principal:principalB}).length,1);
assert.equal(service.listForRecipient({principal:intruder}).length,0);
assert.throws(()=>service.markRead({principal:principalB,notificationId:"n1"}),/Not authorized/);
assert.throws(()=>service.markRead({principal:intruder,notificationId:"n1"}),/Not authorized/);
service.markRead({principal:principalA,notificationId:"n1"});
assert.equal(service.listForRecipient({principal:principalA,status:"read"}).length,1);
service.acknowledge({principal:principalA,notificationId:"n1"});
assert.equal(service.listForRecipient({principal:principalA,status:"acknowledged"}).length,1);
assert.equal(service.auditStore.length,4);
assert.throws(()=>service.create({principal:principalA,id:"n1",organizationId:"org-a",recipientId:"user-a",title:"Duplicate",message:"This must not overwrite the existing notification."}),/Notification ID already exists/);
const replay = service.create({principal:principalA,id:"n-replay",organizationId:"org-a",recipientId:"user-a",title:"Replay",message:"This should deduplicate.",deliveryKey:"event-1:rule-1:template-1:user-a"});
assert.equal(replay.id, "n-replay");
const replayAgain = service.create({principal:principalA,id:"n-replay-2",organizationId:"org-a",recipientId:"user-a",title:"Replay again",message:"This should return the existing delivery.",deliveryKey:"event-1:rule-1:template-1:user-a"});
assert.equal(replayAgain.id, "n-replay");
assert.equal(service.notificationStore.size, 3);
assert.throws(()=>service.create({principal:principalA,id:"n3",organizationId:"org-b",recipientId:"user-b",title:"Cross tenant",message:"This must not be created."}),/Not authorized/);
assert.throws(()=>service.markRead({principal:{userId:"user-a",organizationId:"org-a"},notificationId:"n1"}),/Not authorized/);
assert.throws(()=>service.markRead({notificationId:"n1"}),/Trusted principal is required/);

console.log("Notification service tests passed.");

const external = service.create({
  principal: { ...principalA, permissions: [...principalA.permissions, "notification:dispatch"] },
  id: "external-1", organizationId: "org-a", recipientId: "person-1",
  recipientType: "person", channel: "email", required: true, status: "queued",
  title: "Required communication", message: "This is not an inbox item."
});
assert.equal(external.recipientType, "person");
assert.equal(external.channel, "email");
assert.equal(external.required, true);
assert.throws(() => service.markRead({ principal: principalA, notificationId: "external-1" }), /Only User in-app notifications/);
assert.equal(service.listForRecipient({ principal: principalA }).some(item => item.id === "external-1"), false);
