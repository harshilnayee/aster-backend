const { recordError, markListen, markMongoStart, markMongoConnected, markMongoError } = require("./utils/runtimeHealth");

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Promise Rejection (server stayed up):", reason);
  recordError({ source: "unhandledRejection", message: reason?.message || reason });
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception (server stayed up):", err);
  recordError({ source: "uncaughtException", message: err?.message || err });
});

const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, ".env") });
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("./models/User");
const app = require("./app");

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) {
  console.error("Fatal Error: MONGO_URI environment variable is not defined.");
  process.exit(1);
}

const maxRetries = 5;
let retryCount = 0;

async function connectDB() {
  while (retryCount < maxRetries) {
    try {
      markMongoStart();
      await mongoose.connect(MONGO_URI, {
        serverSelectionTimeoutMS: 10000,
        socketTimeoutMS: 45000,
        maxPoolSize: 10,
        minPoolSize: 2,
        family: 4
      });
      markMongoConnected();
      console.log("Successfully connected to MongoDB.");
      return;
    } catch (error) {
      retryCount++;
      markMongoError(error.message);
      console.error(`Database connection failed (attempt ${retryCount}/${maxRetries}):`, error.message);
      if (retryCount >= maxRetries) {
        console.error("Exceeded max database connection retries. Exiting server...");
        process.exit(1);
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }
}

const ALL_FORMS = [
  "preMedical", "postMedical", "eyeExam", "form33", "healthRegister", "xrayReport",
  "4-form-airport-bohw", "5-form-height-pass", "10-form-ophthal-form-6",
  "form09", "form10",
  "11-form-audiometry-front", "12-form-audiometry-back", "13-form-pft-front", "14-form-pft-back", "15-form-vaccination-front",
  "16-form-vaccination-back", "17-form-food-handler-certificate", "18-form-vaccine-ircs-forms-2", "19-form-ecg", "25-form-for-medical-fitness-certificate-format", "26-form-death-certificate",
  "35-form-airport-bohw-ht-front", "36-form-airport-bohw-ht-back", "form23", "medicalExamReport", "newfrom26"
];

async function ensureSuperAdmin() {
  const email = process.env.SUPERADMIN_EMAIL?.toLowerCase().trim();
  const password = process.env.SUPERADMIN_PASSWORD;
  if (!email || !password) {
    return;
  }

  try {
    const existing = await User.findOne({ email });
    if (existing) {
      if (existing.role !== "superadmin") {
        existing.role = "superadmin";
        existing.formAccess = ALL_FORMS;
        existing.isActive = true;
        await existing.save();
        console.log("Upgraded existing account to developer super-user.");
      }
      return;
    }

    const user = new User({
      name: process.env.SUPERADMIN_NAME || "Platform Developer",
      email,
      password,
      role: "superadmin",
      formAccess: ALL_FORMS,
      isActive: true
    });
    await user.save();
    console.log("Developer super-user account created from environment variables.");
  } catch (err) {
    console.error("Failed to ensure developer super-user account:", err.message);
  }
}

async function autoSeed() {
  try {
    if (process.env.NODE_ENV === "production") {
      return;
    }
    const userCount = await User.countDocuments();
    if (userCount === 0) {
      console.log("No users found in database. Auto-seeding default users (development only)...");
      const usersToSeed = [
        {
          name: "System Admin",
          email: "admin@drsvl.com",
          password: "AdminSajan@2026",
          role: "admin",
          formAccess: ALL_FORMS,
          isActive: true
        }
      ];
      for (const u of usersToSeed) {
        const newUser = new User(u);
        await newUser.save();
      }
      console.log("Auto-seeding default users completed successfully.");
    }
  } catch (err) {
    console.error("Auto-seeding default users failed:", err);
  }
}

async function migrateDefaultGenders() {
  return;
}

const PORT = process.env.PORT || 5000;
let server;

// Open the port first so Render can mark the service ready while MongoDB connects.
server = app.listen(PORT, () => {
  markListen();
  console.log(`Server running in ${process.env.NODE_ENV || "production"} mode on port ${PORT}`);
});

connectDB()
  .then(async () => {
    await ensureSuperAdmin();
    await autoSeed();
    await migrateDefaultGenders();
  })
  .catch((err) => {
    console.error("Database startup failed:", err.message);
    process.exit(1);
  });

function handleShutdown(signal) {
  console.log(`Received ${signal}. Starting graceful shutdown...`);
  if (server) {
    server.close(async () => {
      console.log("HTTP server closed.");
      try {
        await mongoose.connection.close();
        console.log("MongoDB connection closed safely.");
        process.exit(0);
      } catch (err) {
        console.error("Error closing MongoDB connection:", err.message);
        process.exit(1);
      }
    });
  } else {
    process.exit(0);
  }
}

process.on("SIGTERM", () => handleShutdown("SIGTERM"));
process.on("SIGINT", () => handleShutdown("SIGINT"));

module.exports = app;
