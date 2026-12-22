const { createAppState, createHandler } = require("../backend/src/app");
const { AuthenticationService } = require("../backend/src/services/authenticationService");

let handler;

function respondNotFound(res) {
  res.statusCode = 404;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify({ error: "Preview demo API is disabled" }));
}

module.exports = async function previewApi(req, res) {
  // This isolated demo API is never enabled for production deployments.
  if (process.env.VERCEL_ENV !== "preview" || process.env.PREVIEW_DEMO_MODE !== "true") {
    return respondNotFound(res);
  }

  try {
    if (!handler) {
      const authenticationService = new AuthenticationService();
      const state = createAppState({ authenticationService });
      handler = createHandler(state, {
        allowDevelopmentBypass: false,
        allowPreviewDemoLogin: true
      });
    }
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
