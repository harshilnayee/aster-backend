const { MongoMemoryServer } = require("mongodb-memory-server");
const mongoose = require("mongoose");
const User = require("../models/User");

let memoryServer;

async function startTestDb() {
  memoryServer = await MongoMemoryServer.create();
  const uri = memoryServer.getUri();
  process.env.MONGO_URI = uri;
  await mongoose.connect(uri);
  return uri;
}

async function stopTestDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.connection.dropDatabase();
    await mongoose.connection.close();
  }
  if (memoryServer) {
    await memoryServer.stop();
    memoryServer = null;
  }
  delete process.env.MONGO_URI;
}

async function clearCollections() {
  const collections = mongoose.connection.collections;
  for (const key of Object.keys(collections)) {
    await collections[key].deleteMany({});
  }
}

async function createClinicAdmin(overrides = {}) {
  const user = new User({
    name: "Test Admin",
    email: "admin@test.clinic",
    password: "TestAdmin@2026",
    role: "admin",
    formAccess: ["preMedical", "form33"],
    isActive: true,
    clinicId: new mongoose.Types.ObjectId(),
    ...overrides
  });
  await user.save();
  return user;
}

module.exports = {
  startTestDb,
  stopTestDb,
  clearCollections,
  createClinicAdmin
};
