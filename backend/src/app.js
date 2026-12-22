const fs = require("node:fs");
const path = require("node:path");
const { SchedulingService } = require("./services/schedulingService");
const { AppointmentService } = require("./services/appointmentService");
const { AuthenticationService } = require("./services/authenticationService");
const { Resource } = require("./models/resource");
const { Job } = require("./models/job");
const { JobService } = require("./services/jobService");
const { WorkOrderService } = require("./services/workOrderService");
const { FieldVisitService } = require("./services/fieldVisitService");
const { ActualWorkService } = require("./services/actualWorkService");
const { DomainEventService } = require("./services/domainEventService");
const { DomainEventOutboxService } = require("./services/domainEventOutboxService");
const { NotificationService } = require("./services/notificationService");
const { NotificationEventProcessor } = require("./services/notificationEventProcessor");
const { FieldExecutionSyncService } = require("./services/fieldExecutionSyncService");
const { FieldVisitRepository } = require("./repositories/fieldVisitRepository");
const { ActualWorkRepository } = require("./repositories/actualWorkRepository");
const { FieldExecutionOperationRepository } = require("./repositories/fieldExecutionOperationRepository");
const { JobRepository } = require("./repositories/jobRepository");
const { WorkOrderRepository } = require("./repositories/workOrderRepository");
const { ResourceRepository } = require("./repositories/resourceRepository");
const { QualificationRepository } = require("./repositories/qualificationRepository");
const { ResourceQualificationRepository } = require("./repositories/resourceQualificationRepository");
const { AvailabilityRepository } = require("./repositories/availabilityRepository");
const { AppointmentRepository } = require("./repositories/appointmentRepository");
const { SchedulingHoldRepository } = require("./repositories/schedulingHoldRepository");
const { AssignmentRepository } = require("./repositories/assignmentRepository");
const { StatusConfigurationRepository } = require("./repositories/statusConfigurationRepository");
const { ResourceService } = require("./services/resourceService");
const { QualificationService } = require("./services/qualificationService");
const { ResourceQualificationService } = require("./services/resourceQualificationService");
const { AvailabilityService } = require("./services/availabilityService");
const { StatusConfigurationService } = require("./services/statusConfigurationService");
const { AssignmentService } = require("./services/assignmentService");
const { DomainEventRepository } = require("./repositories/domainEventRepository");
const { DomainEventOutboxRepository } = require("./repositories/domainEventOutboxRepository");
const { NotificationRepository } = require("./repositories/notificationRepository");
const { NotificationDeliveryAttemptRepository } = require("./repositories/notificationDeliveryAttemptRepository");
const { NotificationDeliveryWorker } = require("./services/notificationDeliveryWorker");
const { NotificationProviderRegistry } = require("./services/notificationProviderRegistry");
const { withTransaction } = require("./database");
const { IdentityRepository } = require("./repositories/identityRepository");
const { IdentityService } = require("./services/identityService");
const { NotificationConfigurationService } = require("./services/notificationConfigurationService");
const { NotificationTemplateRepository } = require("./repositories/notificationTemplateRepository");
const { NotificationRuleRepository } = require("./repositories/notificationRuleRepository");
const { AuditEventRepository } = require("./repositories/auditEventRepository");

const MAX_BODY_BYTES = 1024 * 1024;
const FRONTEND_FILES = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/auth.js": { file: "auth.js", contentType: "text/javascript; charset=utf-8" },
  "/appShell.js": { file: "appShell.js", contentType: "text/javascript; charset=utf-8" },
  "/assignmentWorkflow.js": { file: "assignmentWorkflow.js", contentType: "text/javascript; charset=utf-8" }
};
const FRONTEND_DIR = path.resolve(__dirname, "../../frontend/src");

function createAppState(seed = {}) {
  const resources = seed.resources || [new Resource({
    id: "auditor-1",
    organizationId: "demo-org",
    name: "Demo Auditor",
    role: "auditor",
    qualifications: ["AMP", "WX", "ASHP", "HS"]
  })];
  const demoAvailability = !seed.availabilities;
  const availabilities = seed.availabilities || [];
  const assignments = seed.assignments || [];
  const holds = seed.holds || [];
  const appointments = seed.appointments || [];
  const workOrders = seed.workOrders || [];
  const fieldVisits = seed.fieldVisits || [];
  const actualWork = seed.actualWork || [];
  const auditEvents = seed.auditEvents || [];
  const domainEvents = seed.domainEvents || [];
  const offlineOperations = seed.offlineOperations || new Map();
  const jobs = seed.jobs || [new Job({
    id: "job-1",
    organizationId: "demo-org",
    title: "Demo Client — 123 Main St",
    clientId: "client-1",
    serviceIds: ["AMP", "WX"],
    statusCode: "ready_to_schedule",
    metadata: { propertyId: "property-1" }
  })];

  const appointmentStore = new Map(
    appointments.map(appointment => [
      JSON.stringify([appointment.organizationId, appointment.id]),
      appointment
    ])
  );
  const jobStore = new Map(jobs.map(job => [JSON.stringify([job.organizationId, job.id]), job]));
  const workOrderStore = new Map(workOrders.map(order => [JSON.stringify([order.organizationId, order.id]), order]));
  const databasePool = seed.databasePool || null;
  const transaction = databasePool
    ? (principal, action, work) => withTransaction(databasePool, { organizationId: principal.organizationId, userId: principal.userId, action }, work)
    : null;
  const identityRepository = databasePool ? new IdentityRepository({ pool: databasePool }) : null;
  const identityService = seed.identityService || (databasePool
    ? new IdentityService({ identityRepository, transaction })
    : null);
  const statusConfigurationRepository = databasePool ? new StatusConfigurationRepository({ pool: databasePool }) : null;
  const statusConfigurationService = seed.statusConfigurationService || new StatusConfigurationService({
    statusStore: seed.statusStore || new Map(),
    auditStore: auditEvents,
    repository: statusConfigurationRepository,
    transaction
  });

  const domainEventRepository = databasePool ? new DomainEventRepository({ pool: databasePool }) : null;
  const domainEventOutboxRepository = databasePool ? new DomainEventOutboxRepository({ pool: databasePool }) : null;
  const notificationRepository = databasePool ? new NotificationRepository({ pool: databasePool }) : null;
  const notificationDeliveryAttemptRepository = databasePool ? new NotificationDeliveryAttemptRepository({ pool: databasePool }) : null;
  const domainEventService = new DomainEventService({
    eventStore: domainEvents,
    auditStore: auditEvents,
    eventRepository: domainEventRepository,
    outboxRepository: domainEventOutboxRepository,
    transaction
  });
  const domainEventOutboxService = new DomainEventOutboxService({
    outboxStore: [],
    auditStore: auditEvents,
    outboxRepository: domainEventOutboxRepository,
    transaction
  });
  const notificationTemplateRepository = databasePool ? new NotificationTemplateRepository({ pool: databasePool }) : null;
  const notificationRuleRepository = databasePool ? new NotificationRuleRepository({ pool: databasePool, templateRepository: notificationTemplateRepository }) : null;
  const auditRepository = databasePool ? new AuditEventRepository({ pool: databasePool }) : null;
  const notificationStore = seed.notificationStore || new Map();
  const notificationConfigurationService = new NotificationConfigurationService({
    templateStore: seed.notificationTemplateStore || new Map(),
    ruleStore: seed.notificationRuleStore || new Map(),
    auditStore: auditEvents,
    ...(databasePool ? { templateRepository: notificationTemplateRepository, ruleRepository: notificationRuleRepository, auditRepository, transaction } : {})
  });
  const notificationService = new NotificationService({
    notificationStore,
    notificationRepository,
    auditRepository,
    transaction,
    auditStore: auditEvents
  });
  const notificationEventProcessor = new NotificationEventProcessor({
    ruleStore: notificationConfigurationService.ruleStore,
    templateStore: notificationConfigurationService.templateStore,
    notificationService,
    deliveryAttemptRepository: notificationDeliveryAttemptRepository,
    configurationService: notificationConfigurationService,
    recipientRepository: identityRepository,
    recipientResolver: seed.notificationRecipientResolver || undefined,
    recipientAuthorizer: seed.notificationRecipientAuthorizer || undefined,
    maxDeliveryAttempts: seed.notificationMaxDeliveryAttempts || 3,
    ...(databasePool ? { transaction, durableConfiguration: true } : {})
  });
  const notificationProviderRegistry = seed.notificationProviderRegistry || new NotificationProviderRegistry();
  const notificationDeliveryWorker = databasePool ? new NotificationDeliveryWorker({
    transaction,
    outboxRepository: domainEventOutboxRepository,
    eventRepository: domainEventRepository,
    notificationEventProcessor,
    notificationRepository,
    deliveryAttemptRepository: notificationDeliveryAttemptRepository,
    providerRegistry: notificationProviderRegistry.providers,
    recipientRepository: identityRepository,
    recipientAuthorizer: seed.notificationRecipientAuthorizer || undefined,
    auditRepository,
    batchSize: seed.notificationWorkerBatchSize || 10,
    leaseMs: seed.notificationWorkerLeaseMs || 30000,
    pollIntervalMs: seed.notificationWorkerPollIntervalMs || 1000,
    maxAttempts: seed.notificationOutboxMaxAttempts || 3,
    providerUnavailableDelayMs: seed.notificationProviderUnavailableDelayMs || 60000,
    backoff: seed.notificationDeliveryBackoff || undefined,
    principalFactory: organizationId => ({
      userId: `notification-worker:${organizationId}`,
      organizationId,
      permissions: ["notification:dispatch", "notification:create", "event:dispatch"]
    })
  }) : null;
  const jobRepository = databasePool ? new JobRepository({ pool: databasePool }) : null;
  const workOrderRepository = databasePool ? new WorkOrderRepository({ pool: databasePool }) : null;
  const resourceRepository = databasePool ? new ResourceRepository({ pool: databasePool }) : null;
  const qualificationRepository = databasePool ? new QualificationRepository({ pool: databasePool }) : null;
  const resourceQualificationRepository = databasePool ? new ResourceQualificationRepository({ pool: databasePool }) : null;
  const availabilityRepository = databasePool ? new AvailabilityRepository({ pool: databasePool }) : null;
  const appointmentRepository = databasePool ? new AppointmentRepository({ pool: databasePool }) : null;
  const schedulingHoldRepository = databasePool ? new SchedulingHoldRepository({ pool: databasePool }) : null;
  const assignmentRepository = databasePool ? new AssignmentRepository({ pool: databasePool }) : null;
  const resourceStore = new Map(resources.map(resource => [JSON.stringify([resource.organizationId || "demo-org", resource.id]), resource]));
  const qualificationStore = new Map();
  const resourceQualificationStore = new Map();
  const availabilityStore = new Map(
    availabilities.filter(availability => availability.id).map(availability => [
      JSON.stringify([availability.organizationId || "demo-org", availability.id]),
      availability
    ])
  );
  const jobService = new JobService({ jobStore, jobRepository, transaction });
  const workOrderService = new WorkOrderService({ workOrderStore, workOrderRepository, transaction, jobService });
  const resourceService = new ResourceService({ resourceStore, resourceRepository, transaction });
  const qualificationService = new QualificationService({ qualificationStore, qualificationRepository, transaction });
  const resourceQualificationService = new ResourceQualificationService({
    resourceQualificationStore,
    resourceQualificationRepository,
    resourceRepository,
    qualificationRepository,
    transaction
  });
  const availabilityService = new AvailabilityService({
    availabilityStore,
    availabilityRepository,
    resourceRepository,
    transaction
  });
  const assignmentStatusResolver = ({ organizationId, entityType, statusCode }) => {
    if (!organizationId || !entityType || !statusCode) return null;
    return statusConfigurationService.statusStore.get(
      [organizationId, entityType, statusCode].join(":")
    ) || null;
  };
  const assignmentService = new AssignmentService({
    assignmentStore: new Map(assignments.map(assignment => [
      JSON.stringify([assignment.organizationId || "demo-org", assignment.id]),
      assignment
    ])),
    assignmentRepository,
    resourceRepository,
    jobRepository,
    workOrderRepository,
    resourceService,
    jobService,
    workOrderService,
    transaction,
    statusResolver: assignmentStatusResolver,
    statusConfigurationService
  });
  const fieldVisitRepository = databasePool ? new FieldVisitRepository({ pool: databasePool }) : null;
  const actualWorkRepository = databasePool ? new ActualWorkRepository({ pool: databasePool }) : null;
  const fieldExecutionOperationRepository = databasePool ? new FieldExecutionOperationRepository({ pool: databasePool }) : null;

  const schedulingService = new SchedulingService({
    resources,
    availabilities,
    assignments,
    holds,
    appointments
  });
  const originalSet = appointmentStore.set.bind(appointmentStore);
  appointmentStore.set = (key, value) => {
    const existing = appointmentStore.get(key);
    const result = originalSet(key, value);
    if (existing) {
      const index = appointments.indexOf(existing);
      if (index >= 0) appointments[index] = value;
    } else {
      appointments.push(value);
    }
    return result;
  };

  const appointmentStatusResolver = ({ organizationId, entityType, statusCode }) => {
    if (!organizationId || !entityType || !statusCode) return null;
    return statusConfigurationService.statusStore.get(
      [organizationId, entityType, statusCode].join(":")
    ) || null;
  };

  const appointmentService = new AppointmentService({
    appointmentStore,
    holdStore: new Map(),
    schedulingHolds: holds,
    schedulingService,
    statusResolver: appointmentStatusResolver,
    appointmentRepository,
    schedulingHoldRepository,
    transaction
  });

  const fieldVisitStore = new Map(fieldVisits.map(visit => [JSON.stringify([visit.organizationId, visit.id]), visit]));
  const actualWorkStore = new Map(actualWork.map(work => [JSON.stringify([work.organizationId, work.id]), work]));
  const fieldVisitService = new FieldVisitService({
    fieldVisitStore,
    appointmentStore,
    workOrderService,
    fieldVisitRepository,
    transaction,
    auditStore: auditEvents,
    domainEventService
  });
  const actualWorkService = new ActualWorkService({
    actualWorkStore,
    fieldVisitStore,
    fieldVisitRepository,
    actualWorkRepository,
    transaction,
    auditStore: auditEvents,
    domainEventService
  });
  const fieldExecutionSyncService = new FieldExecutionSyncService({
    fieldVisitService,
    actualWorkService,
    operationStore: offlineOperations,
    operationRepository: fieldExecutionOperationRepository,
    transaction
  });

  return {
    resources,
    availabilities,
    assignments,
    holds,
    appointments,
    jobs,
    workOrders,
    fieldVisits,
    actualWork,
    auditEvents,
    domainEvents,
    jobService,
    workOrderService,
    resourceService,
    qualificationService,
    resourceQualificationService,
    availabilityService,
    assignmentService,
    assignmentStatusResolver,
    fieldVisitService,
    actualWorkService,
    fieldExecutionSyncService,
    domainEventService,
    domainEventOutboxService,
    notificationService,
    notificationEventProcessor,
    notificationDeliveryWorker,
    notificationProviderRegistry,
    notificationConfigurationService,
    notificationStore,
    notificationTemplateRepository,
    notificationRuleRepository,
    notificationRepository,
    notificationDeliveryAttemptRepository,
    auditRepository,
    demoAvailability,
    schedulingService,
    statusConfigurationService,
    statusConfigurationRepository,
    appointmentStatusResolver,
    appointmentService,
    authenticationService: seed.authenticationService || null,
    identityRepository,
    identityService,
    identityProviderAdapter: seed.identityProviderAdapter || null,
    databasePool,
    transaction
  };
}

function principal() {
  return {
    userId: "demo-user",
    organizationId: "demo-org",
    permissions: ["job:create", "job:read", "workOrder:create", "workOrder:read", "resource:read", "assignment:create", "assignment:read", "assignment:update", "status:create", "status:read", "status:update", "status:transition", "appointment:create", "appointment:read", "appointment:update", "appointment:confirm", "appointment:cancel", "fieldVisit:create", "fieldVisit:read", "fieldVisit:update", "actualWork:create", "actualWork:read", "fieldExecution:sync", "event:emit", "event:read", "notification:create", "notification:read", "notification:acknowledge", "notification:dismiss", "notification:dispatch", "notification:manage"]
  };
}

async function ensureDurableDemoData(state) {
  const localDevelopment = process.env.NODE_ENV === "development";
  const isolatedPreview = process.env.VERCEL_ENV === "preview" && process.env.PREVIEW_DEMO_MODE === "true";
  if (!state.databasePool || (!localDevelopment && !isolatedPreview)) return;
  const demoPrincipal = principal();
  await state.transaction(demoPrincipal, "demo.bootstrap", async db => {
    await db.query(
      "INSERT INTO organizations (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
      ["demo-org", "Demo Organization"]
    );
    await db.query(
      `INSERT INTO clients (id, organization_id, first_name, last_name)
       VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
      ["client-1", "demo-org", "Demo", "Client"]
    );
    await db.query(
      `INSERT INTO properties (id, organization_id, address, city, state, postal_code)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (organization_id, id) DO NOTHING`,
      ["property-1", "demo-org", "123 Main St", "Demo City", "MA", "01000"]
    );
    await db.query(
      `INSERT INTO client_property_relationships
        (id, organization_id, client_id, property_id, relationship_type, start_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT DO NOTHING`,
      ["client-property-1", "demo-org", "client-1", "property-1", "resident"]
    );
    await db.query(
      "INSERT INTO users (id, status) VALUES ($1, 'active') ON CONFLICT (id) DO UPDATE SET status = 'active', updated_at = now()",
      ["demo-user"]
    );
    await db.query(
      "INSERT INTO organization_memberships (organization_id, user_id, status) VALUES ($1, $2, 'active') ON CONFLICT (organization_id, user_id) DO UPDATE SET status = 'active', updated_at = now()",
      ["demo-org", "demo-user"]
    );
    await db.query(
      "INSERT INTO organization_roles (organization_id, id, name, status) VALUES ($1, $2, $3, 'active') ON CONFLICT (organization_id, id) DO UPDATE SET name = EXCLUDED.name, status = 'active', updated_at = now()",
      ["demo-org", "demo-role", "Development Demo"]
    );
    await db.query(
      "INSERT INTO membership_roles (organization_id, user_id, role_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      ["demo-org", "demo-user", "demo-role"]
    );
    await db.query("DELETE FROM role_permissions WHERE organization_id = $1 AND role_id = $2", ["demo-org", "demo-role"]);
    for (const permission of demoPrincipal.permissions) {
      await db.query(
        "INSERT INTO role_permissions (organization_id, role_id, permission_code) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        ["demo-org", "demo-role", permission]
      );
    }
  });
  const demoResources = await state.resourceService.list({ principal: demoPrincipal });
  if (!demoResources.some(resource => resource.id === "auditor-1")) {
    await state.resourceService.create({
      principal: {
        ...demoPrincipal,
        permissions: [...demoPrincipal.permissions, "resource:create"]
      },
      id: "auditor-1",
      name: "Demo Auditor",
      role: "auditor"
    });
  }
  const existing = await state.jobService.getForOrganization({
    organizationId: "demo-org",
    jobId: "job-1"
  });
  if (!existing) {
    await state.jobService.create({
      principal: demoPrincipal,
      id: "job-1",
      title: "Demo Client — 123 Main St",
      clientId: "client-1",
      serviceIds: ["AMP", "WX"],
      statusCode: "ready_to_schedule",
      metadata: { propertyId: "property-1" }
    });
  }
}

function serializeFieldVisit(visit) {
  return {
    ...visit,
    arrivedAt: visit.arrivedAt?.toISOString() ?? null,
    actualStartTime: visit.actualStartTime?.toISOString() ?? null,
    actualEndTime: visit.actualEndTime?.toISOString() ?? null,
    completedAt: visit.completedAt?.toISOString() ?? null,
    closedAt: visit.closedAt?.toISOString() ?? null
  };
}

function serializeAssignment(assignment) {
  return {
    ...assignment,
    startTime: assignment.startTime.toISOString(),
    endTime: assignment.endTime.toISOString()
  };
}

function serializeActualWork(work) {
  return {
    ...work,
    actualStartTime: work.actualStartTime?.toISOString() ?? null,
    actualEndTime: work.actualEndTime?.toISOString() ?? null
  };
}

function staticFile(res, fileConfig) {
  const filePath = path.resolve(FRONTEND_DIR, fileConfig.file);
  if (!filePath.startsWith(FRONTEND_DIR + path.sep)) {
    return json(res, 404, { error: "Route not found" });
  }
  try {
    const body = fs.readFileSync(filePath);
    res.writeHead(200, {
      "Content-Type": fileConfig.contentType,
      "Cache-Control": "no-cache"
    });
    res.end(body);
    return true;
  } catch {
    return json(res, 404, { error: "Frontend asset not found" });
  }
}

function json(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  let body = "";
  let bytes = 0;
  for await (const chunk of req) {
    bytes += Buffer.byteLength(chunk);
    if (bytes > MAX_BODY_BYTES) {
      const error = new Error("Request body is too large");
      error.statusCode = 413;
      throw error;
    }
    body += chunk;
  }
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error("Request body must be valid JSON");
    error.statusCode = 400;
    throw error;
  }
}

function decodeNotificationRouteId(value) {
  try {
    const id = decodeURIComponent(value);
    if (!id || id.includes("/")) throw new Error("Notification resource ID is invalid");
    return id;
  } catch {
    const error = new Error("Notification resource ID is invalid");
    error.statusCode = 400;
    throw error;
  }
}

function parseNotificationVersion(value) {
  if (value === null || value === undefined || value === "") return null;
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    const error = new Error("version must be a positive integer");
    error.statusCode = 400;
    throw error;
  }
  return version;
}

function notificationRouteErrorStatus(error) {
  const message = error?.message || "";
  if (["Notification not found", "Notification template not found", "Notification template version not found", "Notification rule not found"].includes(message)) return 404;
  if (/already exists|^Only .*|^Cannot .*|does not require acknowledgement|changed concurrently/i.test(message)) return 409;
  if (/required|invalid|must be|must contain|not allowed|unsupported/i.test(message)) return 400;
  return null;
}

function ensureDemoAvailability(state, startTime) {
  if (!state.demoAvailability) return;
  const start = new Date(startTime);
  if (Number.isNaN(start.getTime())) return;
  const day = new Date(start);
  day.setUTCHours(0, 0, 0, 0);
  const dayStart = day.getTime();
  const hasAvailability = state.availabilities.some(availability => {
    const existingStart = new Date(availability.startTime).getTime();
    return existingStart >= dayStart && existingStart < dayStart + 24 * 60 * 60000 && availability.resourceId === "auditor-1";
  });
  if (hasAvailability) return;
  state.availabilities.push({
    resourceId: "auditor-1",
    startTime: new Date(day.getTime() + 8 * 60 * 60000).toISOString(),
    endTime: new Date(day.getTime() + 17 * 60 * 60000).toISOString(),
    available: true
  });
}

function createHandler(state, {
  authenticationService = state.authenticationService,
  identityProviderAdapter = state.identityProviderAdapter,
  allowDevelopmentBypass =
    process.env.NODE_ENV === "development" &&
    process.env.ALLOW_DEVELOPMENT_AUTH_BYPASS === "true",
  allowPreviewDemoLogin = false
} = {}) {
  return async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      const path = url.pathname;

      if (req.method === "GET" && path === "/health") {
        return json(res, 200, { status: "ok", service: "scheduling-platform" });
      }
      if (req.method === "GET" && FRONTEND_FILES[path]) {
        return staticFile(res, FRONTEND_FILES[path]);
      }
      if (req.method === "POST" && path === "/api/auth/dev-login") {
        if (process.env.NODE_ENV !== "development" && !allowPreviewDemoLogin) {
          return json(res, 404, { error: "Route not found" });
        }
        if (!(authenticationService instanceof AuthenticationService)) {
          const error = new Error("Authentication is not configured");
          error.statusCode = 500;
          throw error;
        }
        return json(res, 200, {
          token: authenticationService.issueToken(principal()),
          userId: "demo-user",
          organizationId: "demo-org"
        });
      }

      let p;
      // The adapter must cryptographically verify the request (signature, issuer, audience, expiry) before returning provider/issuer/subject. The resulting identity is still not authorization: persisted membership and role permissions below are authoritative.
      if (identityProviderAdapter) {
        if (!state.identityService || typeof identityProviderAdapter.authenticateRequest !== "function") {
          const error = new Error("External identity authentication is not configured");
          error.statusCode = 503;
          throw error;
        }
        const verifiedIdentity = await identityProviderAdapter.authenticateRequest(req);
        if (!verifiedIdentity?.provider || !verifiedIdentity?.issuer || !verifiedIdentity?.subject || !verifiedIdentity?.organizationId) {
          const error = new Error("Authentication required");
          error.statusCode = 401;
          throw error;
        }
        const resolvedPrincipal = await state.identityService.resolveExternalIdentity(verifiedIdentity);
        if (!resolvedPrincipal) {
          const error = new Error("Authentication required");
          error.statusCode = 401;
          throw error;
        }
        p = { ...resolvedPrincipal, authenticatedAt: verifiedIdentity.authenticatedAt || null,
          expiresAt: verifiedIdentity.expiresAt || null, sessionId: verifiedIdentity.sessionId || null,
          authMethod: verifiedIdentity.authMethod || verifiedIdentity.provider };
      } else if (allowDevelopmentBypass) {
        p = principal();
      } else {
        if (process.env.NODE_ENV === "production" && !state.identityService && !allowPreviewDemoLogin) {
          const error = new Error("Identity persistence is not configured");
          error.statusCode = 503;
          throw error;
        }
        if (!(authenticationService instanceof AuthenticationService)) {
          const error = new Error("Authentication is not configured");
          error.statusCode = 500;
          throw error;
        }
        p = authenticationService.authenticateAuthorizationHeader(req.headers.authorization);
        if (state.identityService) {
          const resolvedPrincipal = await state.identityService.resolvePrincipal({
            userId: p.userId,
            organizationId: p.organizationId
          });
          if (!resolvedPrincipal) {
            const error = new Error("Authentication required");
            error.statusCode = 401;
            throw error;
          }
          p = { ...resolvedPrincipal, authenticatedAt: p.authenticatedAt, expiresAt: p.expiresAt,
            sessionId: p.sessionId, authMethod: p.authMethod || resolvedPrincipal.authMethod };
        }
      }

      if (req.method === "GET" && path === "/api/auth/me") {
        return json(res, 200, {
          userId: p.userId,
          organizationId: p.organizationId,
          permissions: p.permissions,
          authenticatedAt: p.authenticatedAt?.toISOString?.() || null,
          expiresAt: p.expiresAt?.toISOString?.() || null,
          authMethod: p.authMethod || "bearer"
        });
      }

      if (req.method === "GET" && path === "/api/notifications") {
        const status = url.searchParams.get("status");
        const inboxStatuses = ["unread", "read", "acknowledged", "dismissed", "expired"];
        if (status && !inboxStatuses.includes(status)) return json(res, 400, { error: "status is not a valid inbox status" });
        return json(res, 200, await state.notificationService.listForRecipient({ principal: p, status }));
      }
      const notificationAction = path.match(/^\/api\/notifications\/([^/]+)\/(read|acknowledge|dismiss)$/);
      if (req.method === "POST" && notificationAction) {
        const notificationId = decodeNotificationRouteId(notificationAction[1]);
        const action = notificationAction[2];
        try {
          const notification = action === "read"
            ? await state.notificationService.markRead({ principal: p, notificationId })
            : action === "acknowledge"
              ? await state.notificationService.acknowledge({ principal: p, notificationId })
              : await state.notificationService.dismiss({ principal: p, notificationId });
          return json(res, 200, notification);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }

      if (req.method === "GET" && path === "/api/notification-templates") {
        const includeVersionsValue = url.searchParams.get("includeVersions");
        if (includeVersionsValue !== null && !["true", "false"].includes(includeVersionsValue)) {
          return json(res, 400, { error: "includeVersions must be true or false" });
        }
        return json(res, 200, await state.notificationConfigurationService.listTemplates({
          principal: p, includeVersions: includeVersionsValue !== "false"
        }));
      }
      if (req.method === "POST" && path === "/api/notification-templates") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        if (input.organizationId && input.organizationId !== p.organizationId) return json(res, 403, { error: "Not authorized for the requested organization" });
        try {
          const template = await state.notificationConfigurationService.createTemplate({ ...input, principal: p, organizationId: p.organizationId });
          return json(res, 201, template);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }
      const notificationTemplateVersionAction = path.match(/^\/api\/notification-templates\/([^/]+)\/versions$/);
      if (req.method === "POST" && notificationTemplateVersionAction) {
        const templateId = decodeNotificationRouteId(notificationTemplateVersionAction[1]);
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        if (input.organizationId && input.organizationId !== p.organizationId) return json(res, 403, { error: "Not authorized for the requested organization" });
        const { sourceVersion, organizationId, ...versionInput } = input;
        try {
          const template = await state.notificationConfigurationService.createTemplateVersion({
            principal: p, templateId,
            sourceVersion: sourceVersion === undefined || sourceVersion === null ? undefined : parseNotificationVersion(sourceVersion),
            input: versionInput
          });
          return json(res, 201, template);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }
      const notificationTemplateAction = path.match(/^\/api\/notification-templates\/([^/]+)\/(publish|archive)$/);
      if (req.method === "POST" && notificationTemplateAction) {
        const templateId = decodeNotificationRouteId(notificationTemplateAction[1]);
        const version = parseNotificationVersion(url.searchParams.get("version"));
        try {
          const template = notificationTemplateAction[2] === "publish"
            ? await state.notificationConfigurationService.publishTemplate({ principal: p, templateId, version })
            : await state.notificationConfigurationService.archiveTemplate({ principal: p, templateId, version });
          return json(res, 200, template);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }
      const notificationTemplateItem = path.match(/^\/api\/notification-templates\/([^/]+)$/);
      if (req.method === "GET" && notificationTemplateItem) {
        const templateId = decodeNotificationRouteId(notificationTemplateItem[1]);
        const version = parseNotificationVersion(url.searchParams.get("version"));
        try {
          const template = await state.notificationConfigurationService.getTemplate({ principal: p, templateId, version });
          if (!template) return json(res, 404, { error: "Notification template not found" });
          return json(res, 200, template);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }

      if (req.method === "GET" && path === "/api/notification-rules") {
        return json(res, 200, await state.notificationConfigurationService.listRules({ principal: p }));
      }
      if (req.method === "POST" && path === "/api/notification-rules") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        if (input.organizationId && input.organizationId !== p.organizationId) return json(res, 403, { error: "Not authorized for the requested organization" });
        try {
          const rule = await state.notificationConfigurationService.createRule({ ...input, principal: p, organizationId: p.organizationId });
          return json(res, 201, rule);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }
      const notificationRuleAction = path.match(/^\/api\/notification-rules\/([^/]+)\/(publish|archive)$/);
      if (req.method === "POST" && notificationRuleAction) {
        const ruleId = decodeNotificationRouteId(notificationRuleAction[1]);
        try {
          const rule = notificationRuleAction[2] === "publish"
            ? await state.notificationConfigurationService.publishRule({ principal: p, ruleId })
            : await state.notificationConfigurationService.archiveRule({ principal: p, ruleId });
          return json(res, 200, rule);
        } catch (error) {
          error.statusCode ||= notificationRouteErrorStatus(error);
          throw error;
        }
      }
      const notificationRuleItem = path.match(/^\/api\/notification-rules\/([^/]+)$/);
      if (req.method === "GET" && notificationRuleItem) {
        const ruleId = decodeNotificationRouteId(notificationRuleItem[1]);
        const rule = await state.notificationConfigurationService.getRule({ principal: p, ruleId });
        if (!rule) return json(res, 404, { error: "Notification rule not found" });
        return json(res, 200, rule);
      }

      if (req.method === "GET" && path === "/api/statuses") {
        const statuses = await state.statusConfigurationService.listStatuses({
          principal: p,
          entityType: url.searchParams.get("entityType")
        });
        return json(res, 200, statuses);
      }
      if (req.method === "POST" && path === "/api/statuses") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          return json(res, 400, { error: "Request body must be a JSON object" });
        }
        if (input.organizationId && input.organizationId !== p.organizationId) {
          return json(res, 403, { error: "Not authorized for the requested organization" });
        }
        try {
          const status = await state.statusConfigurationService.createStatus({
            ...input, principal: p, organizationId: p.organizationId
          });
          return json(res, 201, status);
        } catch (error) {
          if (error.message === "Status code already exists" || error.message === "An initial status already exists for this entity type") error.statusCode ||= 409;
          else if (["id is required", "organizationId is required", "entityType is required", "code is required", "label is required", "Invalid status category", "sortOrder must be an integer", "metadata must be an object"].includes(error.message)) error.statusCode ||= 400;
          throw error;
        }
      }
      if (req.method === "PUT" && path === "/api/statuses/transitions") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        try {
          const toCodes = await state.statusConfigurationService.setTransitions({
            principal: p, entityType: input.entityType, fromCode: input.fromCode, toCodes: input.toCodes
          });
          return json(res, 200, { entityType: input.entityType, fromCode: input.fromCode, toCodes });
        } catch (error) {
          if (error.message === "Status not found") error.statusCode ||= 404;
          else if (["entityType, fromCode, and toCodes are required", "Terminal status cannot have outgoing transitions"].includes(error.message)) error.statusCode ||= 400;
          throw error;
        }
      }
      if (req.method === "GET" && path === "/api/jobs") {
        return json(res, 200, await state.jobService.list({ principal: p }));
      }
      if (req.method === "GET" && path === "/api/work-orders") {
        return json(res, 200, await state.workOrderService.list({
          principal: p,
          jobId: url.searchParams.get("jobId")
        }));
      }
      if (req.method === "POST" && path === "/api/work-orders") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          return json(res, 400, { error: "Request body must be a JSON object" });
        }
        if (input.organizationId && input.organizationId !== p.organizationId) {
          return json(res, 403, { error: "Not authorized for the requested organization" });
        }
        const workOrder = await state.workOrderService.create({
          ...input,
          principal: p,
          organizationId: p.organizationId
        });
        return json(res, 201, workOrder);
      }
      if (req.method === "GET" && path === "/api/assignments") {
        const startTime = url.searchParams.get("startTime");
        const endTime = url.searchParams.get("endTime");
        for (const [name, value] of [["startTime", startTime], ["endTime", endTime]]) {
          if (value && Number.isNaN(new Date(value).getTime())) {
            return json(res, 400, { error: `${name} must be a valid date` });
          }
        }
        const assignments = await state.assignmentService.list({
          principal: p,
          resourceId: url.searchParams.get("resourceId"),
          startTime,
          endTime
        });
        return json(res, 200, assignments.map(serializeAssignment));
      }
      if (req.method === "GET" && /^\/api\/assignments\/[^/]+$/.test(path)) {
        const assignmentId = path.slice("/api/assignments/".length);
        try {
          const assignment = await state.assignmentService.get({ principal: p, assignmentId });
          return json(res, 200, serializeAssignment(assignment));
        } catch (error) {
          if (error.message === "Assignment not found") error.statusCode ||= 404;
          throw error;
        }
      }
      if (req.method === "POST" && path === "/api/assignments") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          return json(res, 400, { error: "Request body must be a JSON object" });
        }
        if (input.organizationId && input.organizationId !== p.organizationId) {
          return json(res, 403, { error: "Not authorized for the requested organization" });
        }
        try {
          const assignment = await state.assignmentService.create({
            ...input,
            principal: p,
            organizationId: p.organizationId
          });
          return json(res, 201, serializeAssignment(assignment));
        } catch (error) {
          if (["Assignment ID already exists", "Resource is already assigned to an overlapping assignment"].includes(error.message)) {
            error.statusCode ||= 409;
          } else if (["Resource not found", "Job not found", "Work order not found", "Assignment not found"].includes(error.message)) {
            error.statusCode ||= 404;
          } else if ([
            "id is required", "resourceId is required", "jobId or workOrderId is required",
            "startTime and endTime are required", "endTime must be after startTime", "metadata must be an object"
          ].includes(error.message)) {
            error.statusCode ||= 400;
          }
          throw error;
        }
      }
      const assignmentStatusAction = path.match(/^\/api\/assignments\/([^/]+)\/status$/);
      if (req.method === "PATCH" && assignmentStatusAction) {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        const assignment = await state.assignmentService.transitionStatus({
          principal: p,
          assignmentId: assignmentStatusAction[1],
          expectedStatusCode: input.expectedStatusCode,
          statusCode: input.statusCode,
          reason: input.reason ?? null,
          metadata: input.metadata ?? {}
        });
        return json(res, 200, serializeAssignment(assignment));
      }
      if (req.method === "GET" && path === "/api/resources") {
        const resources = await state.resourceService.list({ principal: p });
        return json(res, 200, resources.filter(resource => resource.active !== false));
      }
      if (req.method === "GET" && path === "/api/appointments") {
        const appointments = await state.appointmentService.list({ principal: p });
        return json(res, 200, appointments.map(appointment => ({
          ...appointment,
          startTime: appointment.startTime.toISOString(),
          endTime: appointment.endTime.toISOString()
        })));
      }
      if (req.method === "GET" && path === "/api/availability") {
        const duration = Number(url.searchParams.get("durationMinutes") || 90);
        if (!Number.isInteger(duration) || duration <= 0) {
          return json(res, 400, { error: "durationMinutes must be a positive integer" });
        }
        const start = url.searchParams.get("start") || new Date().toISOString();
        const end = url.searchParams.get("end") || new Date(new Date(start).getTime() + 9 * 60 * 60000).toISOString();
        ensureDemoAvailability(state, start);
        if (state.databasePool) {
          const [appointments, assignments] = await Promise.all([
            state.appointmentService.list({ principal: p, startTime: start, endTime: end }),
            state.assignmentService.list({ principal: p, startTime: start, endTime: end })
          ]);
          state.appointments.splice(0, state.appointments.length, ...appointments);
          state.assignments.splice(0, state.assignments.length, ...assignments);
        }
        const slots = state.schedulingService.findAvailableSlots({
          organizationId: p.organizationId,
          serviceIds: (url.searchParams.get("services") || "AMP").split(",").filter(Boolean),
          startTime: start,
          endTime: end,
          durationMinutes: duration
        });
        return json(res, 200, slots.map(slot => ({
          ...slot,
          startTime: slot.startTime.toISOString(),
          endTime: slot.endTime.toISOString()
        })));
      }
      if (req.method === "POST" && path === "/api/field-execution/sync") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          return json(res, 400, { error: "Request body must be a JSON object" });
        }
        const results = await state.fieldExecutionSyncService.sync({
          principal: p,
          operations: input.operations
        });
        return json(res, 200, {
          results,
          summary: {
            applied: results.filter(result => result.status === "applied").length,
            duplicate: results.filter(result => result.status === "duplicate").length,
            conflicts: results.filter(result => result.status === "conflict").length,
            rejected: results.filter(result => result.status === "rejected").length
          }
        });
      }
      if (req.method === "GET" && path === "/api/field-visits") {
        const visits = await state.fieldVisitService.list({
          principal: p,
          appointmentId: url.searchParams.get("appointmentId"),
          workOrderId: url.searchParams.get("workOrderId"),
          resourceId: url.searchParams.get("resourceId")
        });
        return json(res, 200, visits.map(serializeFieldVisit));
      }
      if (req.method === "GET" && path.startsWith("/api/field-visits/")) {
        const id = path.slice("/api/field-visits/".length);
        return json(res, 200, serializeFieldVisit(await state.fieldVisitService.get({ principal: p, fieldVisitId: id })));
      }
      if (req.method === "POST" && path === "/api/field-visits") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        const visit = await state.fieldVisitService.create({ ...input, principal: p, organizationId: p.organizationId });
        return json(res, 201, serializeFieldVisit(visit));
      }
      const fieldVisitAction = path.match(/^\/api\/field-visits\/([^/]+)\/(arrive|start|stop|complete|close-incomplete)$/);
      if (req.method === "POST" && fieldVisitAction) {
        const input = await readBody(req);
        const fieldVisitId = fieldVisitAction[1];
        const action = fieldVisitAction[2];
        const payload = { principal: p, fieldVisitId, ...(input && typeof input === "object" && !Array.isArray(input) ? input : {}) };
        const visit = action === "arrive"
          ? await state.fieldVisitService.arrive(payload)
          : action === "start"
            ? await state.fieldVisitService.start(payload)
            : action === "stop"
              ? await state.fieldVisitService.stop(payload)
              : action === "complete"
                ? await state.fieldVisitService.complete(payload)
                : await state.fieldVisitService.closeIncomplete(payload);
        return json(res, 200, serializeFieldVisit(visit));
      }
      if (req.method === "GET" && path === "/api/actual-work") {
        const work = await state.actualWorkService.list({
          principal: p,
          fieldVisitId: url.searchParams.get("fieldVisitId"),
          workOrderId: url.searchParams.get("workOrderId")
        });
        return json(res, 200, work.map(serializeActualWork));
      }
      if (req.method === "GET" && path.startsWith("/api/actual-work/")) {
        const id = path.slice("/api/actual-work/".length);
        return json(res, 200, serializeActualWork(await state.actualWorkService.get({ principal: p, actualWorkId: id })));
      }
      if (req.method === "POST" && path === "/api/actual-work") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) return json(res, 400, { error: "Request body must be a JSON object" });
        const work = await state.actualWorkService.create({ ...input, principal: p, organizationId: p.organizationId });
        return json(res, 201, serializeActualWork(work));
      }
      if (req.method === "POST" && path === "/api/appointments") {
        const input = await readBody(req);
        if (!input || typeof input !== "object" || Array.isArray(input)) {
          return json(res, 400, { error: "Request body must be a JSON object" });
        }
        if (input.organizationId && input.organizationId !== p.organizationId) {
          return json(res, 403, { error: "Not authorized for the requested organization" });
        }
        // Vercel preview requests can reach different serverless instances.
        // Rebuild today's deterministic demo availability on the write instance,
        // but never manufacture availability for arbitrary dates supplied by a client.
        const requestedStart = new Date(input.startTime);
        const today = new Date();
        const isCurrentUtcDay = !Number.isNaN(requestedStart.getTime()) &&
          requestedStart.toISOString().slice(0, 10) === today.toISOString().slice(0, 10);
        const previewDemoMode = process.env.VERCEL_ENV === "preview" &&
          process.env.PREVIEW_DEMO_MODE === "true";
        if (state.demoAvailability && previewDemoMode && isCurrentUtcDay) {
          ensureDemoAvailability(state, input.startTime);
        }
        const appointment = await state.appointmentService.create({
          ...input,
          principal: p,
          organizationId: p.organizationId,
          enforceAvailability: true
        });
        return json(res, 201, {
          ...appointment,
          startTime: appointment.startTime.toISOString(),
          endTime: appointment.endTime.toISOString()
        });
      }
      return json(res, 404, { error: "Route not found" });
    } catch (error) {
      if (error.statusCode === 413) return json(res, 413, { error: error.message });
      if (error.message === "Not authorized") return json(res, 403, { error: error.message });
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      if (status >= 500) {
        console.error("Unhandled application error", error);
        return json(res, 500, { error: "Internal server error" });
      }
      return json(res, status, { error: error.message });
    }
  };
}

module.exports = { createAppState, createHandler, ensureDurableDemoData };
