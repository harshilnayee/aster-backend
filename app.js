const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const path = require("path");
const compression = require("compression");
const { recordError } = require("./utils/runtimeHealth");

// Load .env for normal runs. Tests set their own env before requiring this file
// and must not rely on server/.env MONGO_URI (they use mongodb-memory-server).
if (process.env.NODE_ENV !== "test") {
  require("dotenv").config({ path: path.resolve(__dirname, ".env") });
  require("dotenv").config();
}

const app = express();
app.set("trust proxy", 1);

app.use(compression({
  level: 6,
  threshold: 1024,
  filter: (req, res) => {
    if (req.headers["x-no-compression"]) return false;
    const type = res.getHeader("Content-Type");
    if (typeof type === "string") {
      if (type.includes("zip") || type.includes("pdf") || type.includes("image/")) {
        return false;
      }
    }
    return compression.filter(req, res);
  }
}));

app.use(helmet());

const allowedOrigins = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:5174",
  "http://127.0.0.1:5174",
  "https://aster-medcare.vercel.app",
  "https://drsvl.vercel.app",
  process.env.CLIENT_URL
].filter(Boolean);

const isLocalOrigin = (origin) => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin) || isLocalOrigin(origin)) {
        callback(null, true);
      } else {
        const err = new Error("Origin not allowed by CORS");
        err.statusCode = 403;
        callback(err);
      }
    },
    credentials: true,
    exposedHeaders: ["Content-Disposition"],
    optionsSuccessStatus: 200
  })
);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ limit: "10mb", extended: true }));

app.get("/health", async (req, res) => {
  try {
    const dbOk = mongoose.connection.readyState === 1;
    res.status(200).json({
      status: dbOk ? "UP" : "DEGRADED",
      timestamp: Date.now()
    });
  } catch (err) {
    res.status(500).json({ status: "DOWN", timestamp: Date.now() });
  }
});

function waitForDatabase(timeoutMs) {
  if (mongoose.connection.readyState === 1) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(mongoose.connection.readyState === 1);
    }, timeoutMs);
    function onConnected() {
      cleanup();
      resolve(true);
    }
    function cleanup() {
      clearTimeout(timer);
      mongoose.connection.off("connected", onConnected);
    }
    mongoose.connection.once("connected", onConnected);
    if (mongoose.connection.readyState === 1) {
      cleanup();
      resolve(true);
    }
  });
}

// The HTTP port opens before MongoDB finishes connecting. Hold API traffic
// briefly instead of letting queries fail while the connection is still starting.
app.use("/api", async (req, res, next) => {
  if (req.method === "OPTIONS" || mongoose.connection.readyState === 1) {
    return next();
  }
  const ready = await waitForDatabase(20000);
  if (ready) return next();
  res.setHeader("Retry-After", "2");
  return res.status(503).json({
    success: false,
    message: "Server is starting. Please retry in a moment."
  });
});

const authRoutes = require("./routes/auth");
const patientRoutes = require("./routes/patients");
const formRoutes = require("./routes/forms");
const fileRoutes = require("./routes/files");
const userRoutes = require("./routes/users");
const analyticsRoutes = require("./routes/analytics");
const pdfRoutes = require("./routes/pdf");
const settingRoutes = require("./routes/settings");
const developerRoutes = require("./routes/developer");
const chatbotRoutes = require("./routes/chatbot");
const inviteRoutes = require("./routes/invites");
const accessRequestRoutes = require("./routes/accessRequests");
const invoiceRoutes = require("./routes/invoices");
const publicRoutes = require("./routes/public");

app.use("/api/auth", authRoutes);
app.use("/api/public", publicRoutes);
app.use("/api/patients", patientRoutes);
app.use("/api/patients", formRoutes);
app.use("/api/patients", fileRoutes);
app.use("/api/users", userRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/forms", pdfRoutes);
app.use("/api/settings", settingRoutes);
app.use("/api/developer", developerRoutes);
app.use("/api/chatbot", chatbotRoutes);
app.use("/api/invites", inviteRoutes);
app.use("/api/access-requests", accessRequestRoutes);
app.use("/api/invoices", invoiceRoutes);

app.use((req, res, next) => {
  res.status(404).json({ message: `Route ${req.originalUrl} not found.` });
});

app.use((err, req, res, next) => {
  console.error("Unhandled Exception:", err);
  const statusCode = err.statusCode || 500;
  if (statusCode >= 500) {
    recordError({
      source: "request",
      message: err.message || "Internal Server Error",
      statusCode,
      path: req.originalUrl,
      method: req.method
    });
  }

  if (err.type === "request.aborted" || err.code === "ECONNABORTED" || res.headersSent) {
    return;
  }

  const message = err.message || "Internal Server Error";

  res.status(statusCode).json({
    status: "error",
    statusCode,
    message,
    stack: process.env.NODE_ENV === "development" ? err.stack : undefined
  });
});

module.exports = app;
