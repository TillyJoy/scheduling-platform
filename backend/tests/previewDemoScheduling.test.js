const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createAppState, createHandler } = require("../src/app");
const { AuthenticationService } = require("../src/services/authenticationService");

const AUTH_SECRET = "preview-demo-scheduling-test-secret-at-least-32-bytes";

function request(server, method, path, body, token) {
  return new Promise((resolve, reject) => {
    const address = server.address();
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      hostname: "127.0.0.1",
      port: address.port,
      method,
      path,
      headers: {
        ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
        Authorization: `Bearer ${token}`
      }
    }, response => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", chunk => { data += chunk; });
      response.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch { parsed = data; }
        resolve({ status: response.statusCode, body: parsed });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("preview demo appointment creation rebuilds availability on a separate serverless instance", async () => {
  const previousVercelEnv = process.env.VERCEL_ENV;
  const previousPreviewDemoMode = process.env.PREVIEW_DEMO_MODE;
  process.env.VERCEL_ENV = "preview";
  process.env.PREVIEW_DEMO_MODE = "true";
  const authenticationService = new AuthenticationService({ secret: AUTH_SECRET });
  const token = authenticationService.issueToken({
    userId: "demo-user",
    organizationId: "demo-org",
    permissions: [
      "job:read", "workOrder:create", "workOrder:read", "resource:read",
      "appointment:create", "appointment:read"
    ]
  });

  const availabilityServer = http.createServer(createHandler(
    createAppState({ authenticationService }),
    { allowDevelopmentBypass: false, allowPreviewDemoLogin: true }
  ));
  const appointmentServer = http.createServer(createHandler(
    createAppState({ authenticationService }),
    { allowDevelopmentBypass: false, allowPreviewDemoLogin: true }
  ));

  await Promise.all([
    new Promise(resolve => availabilityServer.listen(0, resolve)),
    new Promise(resolve => appointmentServer.listen(0, resolve))
  ]);

  try {
    const startDate = new Date();
    startDate.setUTCHours(0, 0, 0, 0);
    const start = startDate.toISOString();
    const end = new Date(startDate.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const available = await request(
      availabilityServer,
      "GET",
      `/api/availability?durationMinutes=90&services=AMP,WX&start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`,
      undefined,
      token
    );
    assert.equal(available.status, 200);
    assert.ok(available.body.length > 0);
    const slot = available.body[0];

    const created = await request(appointmentServer, "POST", "/api/appointments", {
      id: "preview-appointment-1",
      clientId: "client-1",
      propertyId: "property-1",
      workOrderId: "preview-work-order-1",
      unitIds: [],
      serviceIds: ["AMP", "WX"],
      memberIds: [slot.resourceId],
      startTime: slot.startTime,
      endTime: slot.endTime
    }, token);

    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.clientId, "client-1");
    assert.equal(created.body.memberIds[0], "auditor-1");
    assert.equal(created.body.startTime, slot.startTime);
    assert.equal(created.body.endTime, slot.endTime);
    assert.equal(created.body.status, "scheduled");

    const listed = await request(appointmentServer, "GET", "/api/appointments", undefined, token);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 1);
    assert.equal(listed.body[0].id, "preview-appointment-1");
  } finally {
    await Promise.all([
      new Promise(resolve => availabilityServer.close(resolve)),
      new Promise(resolve => appointmentServer.close(resolve))
    ]);
    if (previousVercelEnv === undefined) delete process.env.VERCEL_ENV;
    else process.env.VERCEL_ENV = previousVercelEnv;
    if (previousPreviewDemoMode === undefined) delete process.env.PREVIEW_DEMO_MODE;
    else process.env.PREVIEW_DEMO_MODE = previousPreviewDemoMode;
  }
});
