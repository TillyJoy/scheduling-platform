const { createAppState, createHandler, ensureDurableDemoData } = require("../backend/src/app");
const { AuthenticationService } = require("../backend/src/services/authenticationService");
const { createDatabasePool, runMigrations } = require("../backend/src/database");

let handlerPromise;

function respondNotFound(res) {
  res.statusCode = 404;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ error: "Preview demo API is disabled" }));
}

async function initializePreviewHandler() {
  const authenticationService = new AuthenticationService();
  const databasePool = process.env.DATABASE_URL
    ? createDatabasePool({
        databaseUrl: process.env.DATABASE_URL,
        ssl: process.env.DATABASE_SSL === "false" ? false : { rejectUnauthorized: true },
        max: 1,
        idleTimeoutMillis: 10000,
        connectionTimeoutMillis: 5000
      })
    : null;

  try {
    if (databasePool) await runMigrations(databasePool);
    const state = createAppState({ authenticationService, databasePool });
    await ensureDurableDemoData(state);
    return createHandler(state, {
      allowDevelopmentBypass: false,
      allowPreviewDemoLogin: true
    });
  } catch (error) {
    if (databasePool) await databasePool.end().catch(() => {});
    throw error;
  }
}

module.exports = async function previewApi(req, res) {
  // This isolated demo API is never enabled for production deployments.
  if (process.env.VERCEL_ENV !== "preview" || process.env.PREVIEW_DEMO_MODE !== "true") {
    return respondNotFound(res);
  }

  try {
    if (!handlerPromise) {
      handlerPromise = initializePreviewHandler().catch(error => {
        handlerPromise = null;
        throw error;
      });
    }
    const handler = await handlerPromise;
    return await handler(req, res);
  } catch (error) {
    console.error("Preview demo API initialization failed", error);
    if (!res.headersSent) {
      res.statusCode = 503;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "Preview demo API is not configured" }));
    }
  }
};
