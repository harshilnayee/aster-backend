/**
 * Test env must never use server/.env MONGO_URI.
 * mongodb-memory-server supplies the URI in each suite's beforeAll.
 */
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-jwt-secret-do-not-use-in-prod";
process.env.JWT_EXPIRES_IN = "1h";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
// Block accidental use of a real Atlas URI if something loads .env later.
delete process.env.MONGO_URI;
delete process.env.SUPERADMIN_EMAIL;
delete process.env.SUPERADMIN_PASSWORD;
