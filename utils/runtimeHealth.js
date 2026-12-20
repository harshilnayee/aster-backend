const MAX_ERRORS = 40;

const boot = {
  processStartedAt: Date.now(),
  listenAt: null,
  mongoConnectStartedAt: null,
  mongoConnectedAt: null,
  mongoConnectMs: null,
  mongoAttempts: 0,
  lastMongoError: null
};

const errors = [];

function sanitize(value) {
  return String(value || "")
    .replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, "[redacted-mongo-uri]")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]")
    .replace(/(password|passwd|pwd|secret|token|authorization|api[_-]?key)\s*[:=]\s*[^\s&]+/gi, "$1=[redacted]")
    .slice(0, 400);
}

function recordError({ source, message, statusCode, path, method } = {}) {
  errors.unshift({
    at: new Date().toISOString(),
    source: source || "server",
    message: sanitize(message || "Unknown error"),
    statusCode: statusCode || null,
    path: path || null,
    method: method || null
  });
  if (errors.length > MAX_ERRORS) errors.length = MAX_ERRORS;
}

function markListen() {
  boot.listenAt = Date.now();
}

function markMongoStart() {
  boot.mongoConnectStartedAt = Date.now();
  boot.mongoAttempts += 1;
}

function markMongoConnected() {
  boot.mongoConnectedAt = Date.now();
  if (boot.mongoConnectStartedAt) {
    boot.mongoConnectMs = boot.mongoConnectedAt - boot.mongoConnectStartedAt;
  }
  boot.lastMongoError = null;
}

function markMongoError(message) {
  boot.lastMongoError = sanitize(message);
  recordError({ source: "mongodb", message });
}

function getRuntimeSnapshot() {
  return {
    processStartedAt: new Date(boot.processStartedAt).toISOString(),
    listenAt: boot.listenAt ? new Date(boot.listenAt).toISOString() : null,
    listenMs: boot.listenAt ? boot.listenAt - boot.processStartedAt : null,
    mongoConnectMs: boot.mongoConnectMs,
    mongoConnectedAt: boot.mongoConnectedAt ? new Date(boot.mongoConnectedAt).toISOString() : null,
    mongoAttempts: boot.mongoAttempts,
    lastMongoError: boot.lastMongoError,
    recentErrors: errors.slice(0, 20)
  };
}

module.exports = {
  recordError,
  markListen,
  markMongoStart,
  markMongoConnected,
  markMongoError,
  getRuntimeSnapshot
};
