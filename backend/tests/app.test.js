const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { createAppState, createHandler } = require("../src/app");
const { AuthenticationService } = require("../src/services/authenticationService");
const { WorkOrder } = require("../src/models/workOrder");
const { Assignment } = require("../src/models/assignment");
const { Notification } = require("../src/models/notification");

const AUTH_SECRET = "test-secret-that-is-at-least-32-bytes-long";

function requestText(server, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const address = server.address();
    const req = http.request({ hostname: "127.0.0.1", port: address.port, method, path, headers }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}

function request(server, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const address = server.address();
    const req = http.request({
      hostname: "127.0.0.1",
      port: address.port,
      method,
      path,
      headers: {"Content-Type": "application/json", ...headers}
    }, res => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function authenticatedServer(permissions = ["job:read", "appointment:create", "appointment:read"]) {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const token = authenticationService.issueToken({
    userId: "demo-user",
    organizationId: "demo-org",
    permissions
  });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  return { server, token };
}

test("authenticated principal context is trusted and client organization headers cannot override it", async () => {
  const { server, token } = authenticatedServer();
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const context = await request(server, "GET", "/api/auth/me", null, {
      Authorization: `Bearer ${token}`,
      "X-Organization-Id": "attacker-org"
    });
    assert.equal(context.status, 200);
    assert.equal(context.body.userId, "demo-user");
    assert.equal(context.body.organizationId, "demo-org");
    assert.deepEqual(context.body.permissions, ["job:read", "appointment:create", "appointment:read"]);

    const jobs = await request(server, "GET", "/api/jobs", null, {
      Authorization: `Bearer ${token}`,
      "X-Organization-Id": "attacker-org"
    });
    assert.equal(jobs.status, 200);
    assert.equal(jobs.body[0].organizationId, "demo-org");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("resource endpoint requires authentication and resource:read permission", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const unauthenticated = await request(server, "GET", "/api/resources");
    assert.equal(unauthenticated.status, 401);

    const noPermission = authenticationService.issueToken({
      userId: "job-reader",
      organizationId: "demo-org",
      permissions: ["job:read"]
    });
    const forbidden = await request(server, "GET", "/api/resources", null, {
      Authorization: `Bearer ${noPermission}`
    });
    assert.equal(forbidden.status, 403);
    assert.deepEqual(forbidden.body, { error: "Not authorized" });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("assignment routes require authentication and assignment permissions", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const unauthenticated = await request(server, "GET", "/api/assignments");
    assert.equal(unauthenticated.status, 401);

    const noPermissionToken = authenticationService.issueToken({
      userId: "unprivileged-user",
      organizationId: "demo-org",
      permissions: []
    });
    const forbiddenRead = await request(server, "GET", "/api/assignments", null, {
      Authorization: `Bearer ${noPermissionToken}`
    });
    assert.equal(forbiddenRead.status, 403);

    const readOnlyToken = authenticationService.issueToken({
      userId: "assignment-reader",
      organizationId: "demo-org",
      permissions: ["assignment:read"]
    });
    const forbiddenCreate = await request(server, "POST", "/api/assignments", {
      id: "assignment-forbidden",
      resourceId: "auditor-1",
      jobId: "job-1",
      startTime: "2026-10-01T09:00:00Z",
      endTime: "2026-10-01T10:00:00Z"
    }, { Authorization: `Bearer ${readOnlyToken}` });
    assert.equal(forbiddenCreate.status, 403);

    const forbiddenTransition = await request(server, "PATCH", "/api/assignments/assignment-demo/status", {
      expectedStatusCode: "scheduled",
      statusCode: "cancelled"
    }, { Authorization: `Bearer ${readOnlyToken}` });
    assert.equal(forbiddenTransition.status, 403);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("assignment API derives tenant scope, serializes dates, and prevents overlap", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({
    authenticationService,
    resources: [
      { id: "auditor-1", organizationId: "demo-org", name: "Demo Auditor" },
      { id: "resource-other", organizationId: "other-org", name: "Other Resource" }
    ],
    jobs: [
      { id: "job-1", organizationId: "demo-org", title: "Demo Job" },
      { id: "job-other", organizationId: "other-org", title: "Other Job" }
    ],
    workOrders: [
      { id: "wo-demo", organizationId: "demo-org", jobId: "job-1", number: "WO-1" },
      { id: "wo-other", organizationId: "other-org", jobId: "job-other", number: "WO-2" }
    ],
    assignments: [
      new Assignment({
        id: "assignment-demo",
        organizationId: "demo-org",
        resourceId: "auditor-1",
        jobId: "job-1",
        startTime: "2026-10-01T09:00:00Z",
        endTime: "2026-10-01T10:00:00Z"
      }),
      new Assignment({
        id: "assignment-other",
        organizationId: "other-org",
        resourceId: "auditor-1",
        jobId: "job-other",
        startTime: "2026-10-01T09:00:00Z",
        endTime: "2026-10-01T10:00:00Z"
      })
    ]
  });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  const demoToken = authenticationService.issueToken({
    userId: "assignment-manager",
    organizationId: "demo-org",
    permissions: ["assignment:create", "assignment:read"]
  });
  const demoAuth = { Authorization: `Bearer ${demoToken}`, "X-Organization-Id": "other-org" };
  try {
    const listed = await request(server, "GET", "/api/assignments", null, demoAuth);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.map(assignment => assignment.id), ["assignment-demo"]);
    assert.equal(listed.body[0].organizationId, "demo-org");
    assert.equal(listed.body[0].startTime, "2026-10-01T09:00:00.000Z");

    const ownAssignment = await request(server, "GET", "/api/assignments/assignment-demo", null, demoAuth);
    assert.equal(ownAssignment.status, 200);
    assert.equal(ownAssignment.body.organizationId, "demo-org");

    const created = await request(server, "POST", "/api/assignments", {
      id: "assignment-new",
      organizationId: "demo-org",
      resourceId: "auditor-1",
      jobId: "job-1",
      startTime: "2026-10-01T10:00:00Z",
      endTime: "2026-10-01T11:00:00Z"
    }, demoAuth);
    assert.equal(created.status, 201);
    assert.equal(created.body.organizationId, "demo-org");

    const createdForWorkOrder = await request(server, "POST", "/api/assignments", {
      id: "assignment-work-order",
      resourceId: "auditor-1",
      workOrderId: "wo-demo",
      startTime: "2026-10-01T11:00:00Z",
      endTime: "2026-10-01T12:00:00Z"
    }, demoAuth);
    assert.equal(createdForWorkOrder.status, 201);
    assert.equal(createdForWorkOrder.body.workOrderId, "wo-demo");

    const overlapping = await request(server, "POST", "/api/assignments", {
      id: "assignment-overlap",
      resourceId: "auditor-1",
      jobId: "job-1",
      startTime: "2026-10-01T09:30:00Z",
      endTime: "2026-10-01T10:30:00Z"
    }, demoAuth);
    assert.equal(overlapping.status, 409);

    const spoofedOrganization = await request(server, "POST", "/api/assignments", {
      id: "assignment-spoofed",
      organizationId: "other-org",
      resourceId: "auditor-1",
      jobId: "job-1",
      startTime: "2026-10-01T12:00:00Z",
      endTime: "2026-10-01T13:00:00Z"
    }, demoAuth);
    assert.equal(spoofedOrganization.status, 403);

    const validBeforeRejectedReferences = await request(server, "GET", "/api/assignments", null, demoAuth);
    const acceptedIds = validBeforeRejectedReferences.body.map(assignment => assignment.id);
    const rejectedReferences = [
      {
        id: "assignment-cross-resource",
        resourceId: "resource-other",
        jobId: "job-1"
      },
      {
        id: "assignment-cross-job",
        resourceId: "auditor-1",
        jobId: "job-other"
      },
      {
        id: "assignment-cross-work-order",
        resourceId: "auditor-1",
        workOrderId: "wo-other"
      }
    ];
    for (const rejected of rejectedReferences) {
      const response = await request(server, "POST", "/api/assignments", {
        ...rejected,
        startTime: "2026-10-01T13:00:00Z",
        endTime: "2026-10-01T14:00:00Z"
      }, demoAuth);
      assert.equal(response.status, 404);
      const listedAfterRejection = await request(server, "GET", "/api/assignments", null, demoAuth);
      assert.deepEqual(listedAfterRejection.body.map(assignment => assignment.id), acceptedIds);
    }

    const otherToken = authenticationService.issueToken({
      userId: "other-assignment-reader",
      organizationId: "other-org",
      permissions: ["assignment:read"]
    });
    const otherAuth = { Authorization: `Bearer ${otherToken}` };
    const hidden = await request(server, "GET", "/api/assignments/assignment-demo", null, otherAuth);
    assert.equal(hidden.status, 404);
    const otherAssignments = await request(server, "GET", "/api/assignments", null, otherAuth);
    assert.equal(otherAssignments.status, 200);
    assert.deepEqual(otherAssignments.body.map(assignment => assignment.id), ["assignment-other"]);

    const invalidDate = await request(server, "GET", "/api/assignments?startTime=not-a-date", null, demoAuth);
    assert.equal(invalidDate.status, 400);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("resource endpoint returns only active resources in the authenticated organization", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({
    authenticationService,
    resources: [
      { id: "resource-demo", organizationId: "demo-org", name: "Demo Resource", active: true },
      { id: "resource-other", organizationId: "other-org", name: "Other Resource", active: true },
      { id: "resource-inactive", organizationId: "demo-org", name: "Inactive Resource", active: false }
    ]
  });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const demoToken = authenticationService.issueToken({
      userId: "demo-reader",
      organizationId: "demo-org",
      permissions: ["resource:read"]
    });
    const demoResources = await request(server, "GET", "/api/resources", null, {
      Authorization: `Bearer ${demoToken}`
    });
    assert.equal(demoResources.status, 200);
    assert.deepEqual(demoResources.body.map(resource => resource.id), ["resource-demo"]);

    const otherToken = authenticationService.issueToken({
      userId: "other-reader",
      organizationId: "other-org",
      permissions: ["resource:read"]
    });
    const otherResources = await request(server, "GET", "/api/resources", null, {
      Authorization: `Bearer ${otherToken}`
    });
    assert.equal(otherResources.status, 200);
    assert.deepEqual(otherResources.body.map(resource => resource.id), ["resource-other"]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("development demo login can use the authorized staff assignment workflow", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "development";
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const login = await request(server, "POST", "/api/auth/dev-login", {});
    assert.equal(login.status, 200);

    const context = await request(server, "GET", "/api/auth/me", null, {
      Authorization: `Bearer ${login.body.token}`
    });
    assert.ok(context.body.permissions.includes("assignment:read"));
    assert.ok(context.body.permissions.includes("assignment:create"));

    const resources = await request(server, "GET", "/api/resources", null, {
      Authorization: `Bearer ${login.body.token}`
    });
    assert.equal(resources.status, 200);
    assert.deepEqual(resources.body.map(resource => resource.id), ["auditor-1"]);

    const assignments = await request(server, "GET", "/api/assignments", null, {
      Authorization: `Bearer ${login.body.token}`
    });
    assert.equal(assignments.status, 200);
    assert.deepEqual(assignments.body, []);

    const created = await request(server, "POST", "/api/assignments", {
      id: "development-assignment",
      resourceId: "auditor-1",
      jobId: "job-1",
      startTime: "2035-04-05T09:00:00.000Z",
      endTime: "2035-04-05T10:00:00.000Z"
    }, { Authorization: `Bearer ${login.body.token}` });
    assert.equal(created.status, 201);
    assert.equal(created.body.organizationId, "demo-org");
    assert.equal(created.body.id, "development-assignment");

    const workflowAsset = await requestText(server, "GET", "/assignmentWorkflow.js");
    assert.equal(workflowAsset.status, 200);
    assert.match(workflowAsset.body, /Create assignment/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("protected API routes require authentication", async () => {
  const { server, token } = authenticatedServer();
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const unauthorized = await request(server, "GET", "/api/jobs");
    assert.equal(unauthorized.status, 401);

    const authorized = await request(server, "GET", "/api/jobs", null, {
      Authorization: `Bearer ${token}`
    });
    assert.equal(authorized.status, 200);
    assert.equal(authorized.body.length, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test("application composes domain events and configurable notifications without coupling them to the database", () => {
  const state = createAppState();
  assert.ok(state.domainEventService);
  assert.ok(state.domainEventOutboxService);
  assert.ok(state.notificationService);
  assert.ok(state.notificationConfigurationService);
  assert.ok(state.notificationEventProcessor);
  assert.ok(state.notificationProviderRegistry);
  assert.equal(state.notificationDeliveryWorker, null);
  assert.equal(state.notificationRepository, null);
  assert.equal(state.identityRepository, null);
});

test("application composition wires organization-specific appointment status configuration", () => {
  const state = createAppState();
  const permissions = ["appointment:create", "appointment:read", "status:create", "status:read", "status:update"];

  state.statusConfigurationService.createStatus({
    principal: { userId: "status-admin-a", organizationId: "org-a", permissions },
    id: "appointment-cancelled-a",
    organizationId: "org-a",
    entityType: "appointment",
    code: "closed",
    label: "Closed",
    category: "cancelled"
  });
  state.statusConfigurationService.createStatus({
    principal: { userId: "status-admin-b", organizationId: "org-b", permissions },
    id: "appointment-closed-b",
    organizationId: "org-b",
    entityType: "appointment",
    code: "closed",
    label: "Closed",
    category: "completed"
  });

  const appointmentStatus = state.appointmentStatusResolver({
    organizationId: "org-a",
    entityType: "appointment",
    statusCode: "closed"
  });
  assert.equal(appointmentStatus.organizationId, "org-a");
  assert.equal(appointmentStatus.category, "cancelled");

  const otherOrganizationStatus = state.appointmentStatusResolver({
    organizationId: "org-b",
    entityType: "appointment",
    statusCode: "closed"
  });
  assert.equal(otherOrganizationStatus.organizationId, "org-b");
  assert.equal(otherOrganizationStatus.category, "completed");
});

test("appointment conflict behavior uses organization-specific configured status semantics", () => {
  const state = createAppState({
    resources: [{ id: "shared-resource", qualifications: ["service-a"], active: true }]
  });
  const permissions = ["appointment:create", "appointment:read"];

  state.statusConfigurationService.createStatus({
    principal: {
      userId: "status-admin-a",
      organizationId: "org-a",
      permissions: ["status:create", "status:read", "status:update"]
    },
    id: "appointment-cancelled-a",
    organizationId: "org-a",
    entityType: "appointment",
    code: "closed",
    label: "Closed",
    category: "cancelled"
  });
  state.statusConfigurationService.createStatus({
    principal: {
      userId: "status-admin-b",
      organizationId: "org-b",
      permissions: ["status:create", "status:read", "status:update"]
    },
    id: "appointment-closed-b",
    organizationId: "org-b",
    entityType: "appointment",
    code: "closed",
    label: "Closed",
    category: "completed"
  });

  const principalA = { userId: "user-a", organizationId: "org-a", permissions };
  const principalB = { userId: "user-b", organizationId: "org-b", permissions };

  state.appointmentService.create({
    principal: principalA,
    id: "appointment-a-1",
    organizationId: "org-a",
    clientId: "client-a",
    propertyId: "property-a",
    serviceIds: ["service-a"],
    memberIds: ["shared-resource"],
    startTime: "2026-10-01T10:00:00Z",
    endTime: "2026-10-01T11:00:00Z",
    status: "closed"
  });

  const orgASecond = state.appointmentService.create({
    principal: principalA,
    id: "appointment-a-2",
    organizationId: "org-a",
    clientId: "client-a-2",
    propertyId: "property-a-2",
    serviceIds: ["service-a"],
    memberIds: ["shared-resource"],
    startTime: "2026-10-01T10:30:00Z",
    endTime: "2026-10-01T11:30:00Z",
    status: "scheduled"
  });
  assert.equal(orgASecond.id, "appointment-a-2");

  state.appointmentService.create({
    principal: principalB,
    id: "appointment-b-1",
    organizationId: "org-b",
    clientId: "client-b",
    propertyId: "property-b",
    serviceIds: ["service-a"],
    memberIds: ["shared-resource"],
    startTime: "2026-10-01T10:00:00Z",
    endTime: "2026-10-01T11:00:00Z",
    status: "closed"
  });

  assert.throws(() => state.appointmentService.create({
    principal: principalB,
    id: "appointment-b-2",
    organizationId: "org-b",
    clientId: "client-b-2",
    propertyId: "property-b-2",
    serviceIds: ["service-a"],
    memberIds: ["shared-resource"],
    startTime: "2026-10-01T10:30:00Z",
    endTime: "2026-10-01T11:30:00Z",
    status: "scheduled"
  }), /Resource is already assigned to an overlapping appointment/);
});

test("appointment status configuration preserves default behavior when status is not configured", () => {
  const state = createAppState({
    resources: [{ id: "default-resource", qualifications: ["service-a"], active: true }]
  });
  const principal = { userId: "user-default", organizationId: "org-default", permissions: ["appointment:create", "appointment:read"] };

  state.appointmentService.create({
    principal,
    id: "appointment-default-1",
    organizationId: "org-default",
    clientId: "client-default",
    propertyId: "property-default",
    serviceIds: ["service-a"],
    memberIds: ["default-resource"],
    startTime: "2026-10-01T12:00:00Z",
    endTime: "2026-10-01T13:00:00Z",
    status: "cancelled"
  });

  assert.throws(() => state.appointmentService.create({
    principal,
    id: "appointment-default-2",
    organizationId: "org-default",
    clientId: "client-default-2",
    propertyId: "property-default-2",
    serviceIds: ["service-a"],
    memberIds: ["default-resource"],
    startTime: "2026-10-01T12:30:00Z",
    endTime: "2026-10-01T13:30:00Z",
    status: "scheduled"
  }), /Resource is already assigned to an overlapping appointment/);
});

test("application exposes jobs, availability, and appointment conflict protection", async () => {
  const { server, token } = authenticatedServer();
  await new Promise(resolve => server.listen(0, resolve));
  const auth = { Authorization: `Bearer ${token}` };
  try {
    const jobs = await request(server, "GET", "/api/jobs", null, auth);
    assert.equal(jobs.status, 200);
    assert.equal(jobs.body.length, 1);

    const slots = await request(server, "GET", "/api/availability?durationMinutes=90&start=2026-10-01T08:00:00Z&end=2026-10-01T17:00:00Z", null, auth);
    assert.equal(slots.status, 200);
    assert.ok(slots.body.length > 0);

    const slot = slots.body[0];
    const input = {
      organizationId: "demo-org",
      clientId: "client-1",
      propertyId: "property-1",
      serviceIds: ["AMP"],
      memberIds: [slot.resourceId],
      startTime: slot.startTime,
      endTime: slot.endTime
    };

    const unavailableSlot = await request(server, "POST", "/api/appointments", {
      ...input,
      id: "appointment-unavailable",
      startTime: "2026-10-02T08:30:00Z",
      endTime: "2026-10-02T10:00:00Z"
    }, auth);
    assert.equal(unavailableSlot.status, 409);
    assert.equal(unavailableSlot.body.error, "Requested appointment slot is not available");

    const created = await request(server, "POST", "/api/appointments", {...input, id: "appointment-1"}, auth);
    assert.equal(created.status, 201);

    const list = await request(server, "GET", "/api/appointments", null, auth);
    assert.equal(list.body.length, 1);

    const updatedSlots = await request(server, "GET", `/api/availability?durationMinutes=90&start=${encodeURIComponent(slot.startTime)}&end=${encodeURIComponent(slot.endTime)}`, null, auth);
    assert.equal(updatedSlots.status, 200);
    assert.equal(updatedSlots.body.length, 0);

    const fractionalDuration = await request(server, "POST", "/api/appointments", {
      ...input,
      id: "appointment-fractional-duration",
      startTime: "2026-10-01T11:00:00Z",
      endTime: "2026-10-01T12:00:30Z"
    }, auth);
    assert.equal(fractionalDuration.status, 400);
    assert.equal(fractionalDuration.body.error, "Appointment duration must be a positive whole number of minutes");

    const crossOrg = await request(server, "POST", "/api/appointments", {
      ...input,
      id: "appointment-2",
      organizationId: "other-org"
    }, auth);
    assert.equal(crossOrg.status, 403);

    const conflict = await request(server, "POST", "/api/appointments", {...input, id: "appointment-2", clientId: "client-2"}, auth);
    assert.equal(conflict.status, 409);

    const oversized = await request(server, "POST", "/api/appointments", {
      ...input,
      id: "appointment-3",
      notes: "x".repeat(1024 * 1024)
    }, auth);
    assert.equal(oversized.status, 413);

    const malformedJson = await request(server, "POST", "/api/appointments", "{\"organizationId\":", auth);
    assert.equal(malformedJson.status, 400);
    assert.equal(malformedJson.body.error, "Request body must be valid JSON");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("authenticated scheduler can list and create work orders for the selected job", async () => {
  const { server, token } = authenticatedServer([
    "job:read",
    "workOrder:create",
    "workOrder:read"
  ]);
  await new Promise(resolve => server.listen(0, resolve));
  const auth = { Authorization: `Bearer ${token}` };
  try {
    const jobs = await request(server, "GET", "/api/jobs", null, auth);
    assert.equal(jobs.status, 200);
    assert.equal(jobs.body[0].id, "job-1");
    assert.equal(jobs.body[0].clientId, "client-1");
    assert.equal(jobs.body[0].metadata.propertyId, "property-1");

    const initial = await request(server, "GET", "/api/work-orders?jobId=job-1", null, auth);
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.body, []);

    const created = await request(server, "POST", "/api/work-orders", {
      id: "wo-browser-1",
      jobId: "job-1",
      title: "Browser scheduling work order"
    }, auth);
    assert.equal(created.status, 201);
    assert.equal(created.body.jobId, "job-1");
    assert.equal(created.body.number, "WO-1");

    const listed = await request(server, "GET", "/api/work-orders?jobId=job-1", null, auth);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 1);
    assert.equal(listed.body[0].id, "wo-browser-1");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("application serves the scheduler shell and frontend asset", async () => {
  const server = http.createServer(createHandler(createAppState(), { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const page = await requestText(server, "GET", "/");
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /^text\/html/);
    assert.match(page.body, /<title>Scheduling Platform<\/title>/);
    assert.match(page.body, /<script src="\.\/app\.js"><\/script>/);

    const script = await requestText(server, "GET", "/app.js");
    assert.equal(script.status, 200);
    assert.match(script.headers["content-type"], /^text\/javascript/);
    assert.match(script.body, /\/api\/availability/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test("authenticated field execution API records a visit and actual work", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const token = authenticationService.issueToken({
    userId: "field-worker-1",
    organizationId: "demo-org",
    permissions: [
      "fieldVisit:create",
      "fieldVisit:read",
      "fieldVisit:update",
      "actualWork:create",
      "actualWork:read",
      "event:emit"
    ]
  });
  const workOrder = new WorkOrder({
    id: "wo-field-1",
    organizationId: "demo-org",
    jobId: "job-1",
    number: "WO-1",
    title: "Field execution test"
  });
  const appointment = {
    id: "appointment-field-1",
    organizationId: "demo-org",
    workOrderId: workOrder.id,
    memberIds: ["auditor-1"]
  };
  const state = createAppState({
    authenticationService,
    workOrders: [workOrder],
    appointments: [appointment]
  });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  const auth = { Authorization: `Bearer ${token}` };
  try {
    const unauthorized = await request(server, "GET", "/api/field-visits");
    assert.equal(unauthorized.status, 401);

    const created = await request(server, "POST", "/api/field-visits", {
      id: "visit-api-1",
      appointmentId: appointment.id,
      workOrderId: workOrder.id,
      notes: "Arrival notes",
      observations: [{ code: "condition", value: "normal" }]
    }, auth);
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.resourceIds, ["auditor-1"]);

    const arrived = await request(server, "POST", "/api/field-visits/visit-api-1/arrive", {
      arrivedAt: "2026-10-01T09:55:00Z",
      statusCode: "arrived"
    }, auth);
    assert.equal(arrived.status, 200);

    const started = await request(server, "POST", "/api/field-visits/visit-api-1/start", {
      actualStartTime: "2026-10-01T10:00:00Z",
      statusCode: "in_progress"
    }, auth);
    assert.equal(started.status, 200);

    const work = await request(server, "POST", "/api/actual-work", {
      id: "actual-api-1",
      fieldVisitId: "visit-api-1",
      workOrderId: workOrder.id,
      resourceId: "auditor-1",
      description: "Performed configured work",
      actualStartTime: "2026-10-01T10:05:00Z",
      actualEndTime: "2026-10-01T11:00:00Z",
      quantity: 1,
      unit: "unit"
    }, auth);
    assert.equal(work.status, 201);

    const completed = await request(server, "POST", "/api/field-visits/visit-api-1/complete", {
      actualEndTime: "2026-10-01T11:00:00Z",
      completionData: { requiredField: true },
      statusCode: "completed"
    }, auth);
    assert.equal(completed.status, 200);
    assert.equal(completed.body.completedByUserId, "field-worker-1");
    assert.equal(completed.body.completionData.requiredField, true);

    const events = state.domainEvents.filter(event => event.entityId === "visit-api-1");
    assert.ok(events.some(event => event.eventType === "field_visit.created"));
    assert.ok(events.some(event => event.eventType === "field_visit.arrived"));
    assert.ok(events.some(event => event.eventType === "field_visit.started"));
    assert.ok(events.some(event => event.eventType === "field_visit.completed"));

    const audit = state.auditEvents.filter(event => event.entityId === "visit-api-1");
    assert.ok(audit.length >= 4);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("field execution API enforces tenant and permission boundaries", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const noPermissionToken = authenticationService.issueToken({
      userId: "reader",
      organizationId: "demo-org",
      permissions: ["fieldVisit:read"]
    });
    const forbidden = await request(server, "POST", "/api/field-visits", {
      id: "forbidden-visit",
      appointmentId: "missing",
      workOrderId: "missing"
    }, { Authorization: `Bearer ${noPermissionToken}` });
    assert.equal(forbidden.status, 403);

    const otherTenantToken = authenticationService.issueToken({
      userId: "other-user",
      organizationId: "other-org",
      permissions: ["fieldVisit:read"]
    });
    const otherTenant = await request(server, "GET", "/api/field-visits", null, {
      Authorization: `Bearer ${otherTenantToken}`
    });
    assert.equal(otherTenant.status, 200);
    assert.deepEqual(otherTenant.body, []);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test("status configuration API is authenticated, permission-aware, and tenant-scoped", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const permissions = ["status:create", "status:read", "status:update"];
  const token = authenticationService.issueToken({ userId: "status-admin", organizationId: "demo-org", permissions });
  const otherToken = authenticationService.issueToken({ userId: "other-status-admin", organizationId: "other-org", permissions });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const created = await request(server, "POST", "/api/statuses", {
      id: "assignment-scheduled", entityType: "assignment", code: "scheduled", label: "Scheduled", initial: true
    }, { Authorization: `Bearer ${token}` });
    assert.equal(created.status, 201);
    assert.equal(created.body.organizationId, "demo-org");

    const cancelled = await request(server, "POST", "/api/statuses", {
      id: "assignment-cancelled", entityType: "assignment", code: "cancelled", label: "Cancelled", category: "cancelled"
    }, { Authorization: `Bearer ${token}` });
    assert.equal(cancelled.status, 201);

    const transitions = await request(server, "PUT", "/api/statuses/transitions", {
      entityType: "assignment", fromCode: "scheduled", toCodes: ["cancelled"]
    }, { Authorization: `Bearer ${token}` });
    assert.equal(transitions.status, 200);
    assert.deepEqual(transitions.body.toCodes, ["cancelled"]);

    const listed = await request(server, "GET", "/api/statuses?entityType=assignment", null, {
      Authorization: `Bearer ${token}`
    });
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.map(status => status.code), ["cancelled", "scheduled"]);

    const otherTenant = await request(server, "GET", "/api/statuses?entityType=assignment", null, {
      Authorization: `Bearer ${otherToken}`
    });
    assert.equal(otherTenant.status, 200);
    assert.deepEqual(otherTenant.body, []);

    const forbidden = await request(server, "POST", "/api/statuses", {
      id: "no-permission", entityType: "assignment", code: "blocked", label: "Blocked"
    }, { Authorization: `Bearer ${authenticationService.issueToken({ userId: "reader", organizationId: "demo-org", permissions: ["status:read"] })}` });
    assert.equal(forbidden.status, 403);

  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test("replaceable identity provider adapter resolves verified external subject to server membership and permissions", async () => {
  const state = createAppState({
    identityService: {
      async resolveExternalIdentity(identity) {
        assert.equal(identity.provider, "test-provider");
        assert.equal(identity.issuer, "https://issuer.test.invalid");
        assert.equal(identity.subject, "subject-1");
        if (identity.organizationId !== "org-a") return null;
        return {
          userId: "platform-user-1",
          organizationId: "org-a",
          permissions: ["resource:read"]
        };
      }
    },
    identityProviderAdapter: {
      async authenticateRequest(req) {
        assert.equal(req.headers.authorization, "Bearer provider-token");
        return {
          provider: "test-provider",
          issuer: "https://issuer.test.invalid",
          subject: "subject-1",
          organizationId: "org-a",
          permissions: ["organization:update"],
          authMethod: "test-provider"
        };
      }
    }
  });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const context = await request(server, "GET", "/api/auth/me", null, {
      Authorization: "Bearer provider-token"
    });
    assert.equal(context.status, 200);
    assert.equal(context.body.userId, "platform-user-1");
    assert.equal(context.body.organizationId, "org-a");
    assert.deepEqual(context.body.permissions, ["resource:read"]);
    assert.equal(context.body.permissions.includes("organization:update"), false);

    const denied = await request(server, "GET", "/api/resources", null, {
      Authorization: "Bearer provider-token",
      "X-Organization-Id": "org-b"
    });
    assert.equal(denied.status, 200);
    assert.deepEqual(denied.body, []);

  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test("notification inbox API is authenticated, permission-aware, recipient-scoped, and supports lifecycle actions", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const own = new Notification({
    id: "notification-own", organizationId: "demo-org", recipientId: "demo-user",
    title: "Appointment confirmed", message: "Your appointment is confirmed", requiresAcknowledgement: true
  });
  const other = new Notification({
    id: "notification-other", organizationId: "demo-org", recipientId: "another-user",
    title: "Other user's notice", message: "Not visible in this inbox"
  });
  const noAck = new Notification({
    id: "notification-no-ack", organizationId: "demo-org", recipientId: "demo-user",
    title: "Information", message: "No acknowledgement required"
  });
  state.notificationStore.set(own.id, own);
  state.notificationStore.set(other.id, other);
  state.notificationStore.set(noAck.id, noAck);
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  const token = authenticationService.issueToken({
    userId: "demo-user", organizationId: "demo-org",
    permissions: ["notification:read", "notification:acknowledge", "notification:dismiss"]
  });
  const noPermissionToken = authenticationService.issueToken({ userId: "demo-user", organizationId: "demo-org", permissions: [] });
  try {
    assert.equal((await request(server, "GET", "/api/notifications")).status, 401);
    assert.equal((await request(server, "GET", "/api/notifications", null, { Authorization: `Bearer ${noPermissionToken}` })).status, 403);
    const invalidFilter = await request(server, "GET", "/api/notifications?status=queued", null, { Authorization: `Bearer ${token}` });
    assert.equal(invalidFilter.status, 400);

    const inbox = await request(server, "GET", "/api/notifications", null, { Authorization: `Bearer ${token}` });
    assert.equal(inbox.status, 200);
    assert.deepEqual(inbox.body.map(item => item.id), ["notification-own", "notification-no-ack"]);

    const read = await request(server, "POST", "/api/notifications/notification-own/read", {}, { Authorization: `Bearer ${token}` });
    assert.equal(read.status, 200);
    assert.equal(read.body.status, "read");
    const acknowledged = await request(server, "POST", "/api/notifications/notification-own/acknowledge", {}, { Authorization: `Bearer ${token}` });
    assert.equal(acknowledged.status, 200);
    assert.equal(acknowledged.body.status, "acknowledged");
    const dismissed = await request(server, "POST", "/api/notifications/notification-own/dismiss", {}, { Authorization: `Bearer ${token}` });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.status, "dismissed");

    const invalidAcknowledgement = await request(server, "POST", "/api/notifications/notification-no-ack/acknowledge", {}, { Authorization: `Bearer ${token}` });
    assert.equal(invalidAcknowledgement.status, 409);
    const otherRecipient = await request(server, "POST", "/api/notifications/notification-other/read", {}, { Authorization: `Bearer ${token}` });
    assert.equal(otherRecipient.status, 403);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test("notification configuration API supports tenant-scoped template versioning and rule lifecycle", async () => {
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  const managerToken = authenticationService.issueToken({
    userId: "notification-manager", organizationId: "demo-org", permissions: ["notification:manage"]
  });
  const readerToken = authenticationService.issueToken({
    userId: "notification-reader", organizationId: "demo-org", permissions: ["notification:read"]
  });
  const headers = { Authorization: `Bearer ${managerToken}` };
  try {
    const forbidden = await request(server, "GET", "/api/notification-templates", null, { Authorization: `Bearer ${readerToken}` });
    assert.equal(forbidden.status, 403);
    const wrongTenant = await request(server, "POST", "/api/notification-templates", {
      id: "wrong-tenant-template", organizationId: "other-org", name: "Wrong tenant", channel: "email", body: "Hello"
    }, headers);
    assert.equal(wrongTenant.status, 403);

    const created = await request(server, "POST", "/api/notification-templates", {
      id: "visit-reminder", name: "Visit reminder", channel: "email", subject: "Upcoming visit",
      body: "Hello {{clientName}}", variables: ["clientName"]
    }, headers);
    assert.equal(created.status, 201);
    assert.equal(created.body.status, "draft");
    const publishedV1 = await request(server, "POST", "/api/notification-templates/visit-reminder/publish", {}, headers);
    assert.equal(publishedV1.status, 200);
    assert.equal(publishedV1.body.status, "published");
    assert.equal(publishedV1.body.version, 1);

    const version2 = await request(server, "POST", "/api/notification-templates/visit-reminder/versions", {
      subject: "Updated visit reminder", body: "Hello {{clientName}}, your appointment is {{appointmentTime}}",
      variables: ["clientName", "appointmentTime"]
    }, headers);
    assert.equal(version2.status, 201);
    assert.equal(version2.body.version, 2);
    assert.equal(version2.body.status, "draft");
    const publishedV2 = await request(server, "POST", "/api/notification-templates/visit-reminder/publish?version=2", {}, headers);
    assert.equal(publishedV2.status, 200);
    assert.equal(publishedV2.body.version, 2);
    assert.equal(publishedV2.body.status, "published");

    const rule = await request(server, "POST", "/api/notification-rules", {
      id: "appointment-confirmed-reminder", name: "Appointment confirmed reminder", eventType: "appointment.confirmed",
      conditions: {}, recipientRules: [{ type: "event_payload", path: "recipientId", recipientType: "person" }],
      templateRefs: [{ templateId: "visit-reminder", version: 2 }], allowedChannels: ["email"],
      timing: { mode: "immediate" }, required: true, requiresAcknowledgement: false, priority: "normal", enabled: true
    }, headers);
    assert.equal(rule.status, 201);
    assert.equal(rule.body.status, "draft");
    const publishedRule = await request(server, "POST", "/api/notification-rules/appointment-confirmed-reminder/publish", {}, headers);
    assert.equal(publishedRule.status, 200);
    assert.equal(publishedRule.body.status, "published");
    const rules = await request(server, "GET", "/api/notification-rules", null, headers);
    assert.equal(rules.status, 200);
    assert.equal(rules.body.length, 1);

    const archivedRule = await request(server, "POST", "/api/notification-rules/appointment-confirmed-reminder/archive", {}, headers);
    assert.equal(archivedRule.status, 200);
    assert.equal(archivedRule.body.status, "archived");
    const archivedTemplate = await request(server, "POST", "/api/notification-templates/visit-reminder/archive?version=2", {}, headers);
    assert.equal(archivedTemplate.status, 200);
    assert.equal(archivedTemplate.body.status, "archived");
    const versions = await request(server, "GET", "/api/notification-templates/visit-reminder", null, headers);
    assert.equal(versions.status, 200);
    assert.equal(versions.body.version, 2);
    assert.equal(versions.body.status, "archived");
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test("explicit preview demo mode supports signed demo sessions without enabling production auth bypass", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, {
    allowDevelopmentBypass: false,
    allowPreviewDemoLogin: true
  }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const login = await request(server, "POST", "/api/auth/dev-login");
    assert.equal(login.status, 200);
    assert.equal(login.body.organizationId, "demo-org");

    const session = await request(server, "GET", "/api/auth/me", null, {
      Authorization: `Bearer ${login.body.token}`
    });
    assert.equal(session.status, 200);
    assert.equal(session.body.userId, "demo-user");
    assert.equal(session.body.organizationId, "demo-org");

    const jobs = await request(server, "GET", "/api/jobs", null, {
      Authorization: `Bearer ${login.body.token}`
    });
    assert.equal(jobs.status, 200);
    assert.equal(jobs.body[0].id, "job-1");
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});

test("production demo login remains disabled unless preview demo mode is explicitly enabled", async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const state = createAppState({ authenticationService });
  const server = http.createServer(createHandler(state, { allowDevelopmentBypass: false }));
  await new Promise(resolve => server.listen(0, resolve));
  try {
    const login = await request(server, "POST", "/api/auth/dev-login");
    assert.equal(login.status, 404);
  } finally {
    await new Promise(resolve => server.close(resolve));
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
