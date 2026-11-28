const request = require("supertest");
const { startTestDb, stopTestDb, clearCollections, createClinicAdmin } = require("./helpers");

let app;

beforeAll(async () => {
  await startTestDb();
  app = require("../app");
});

afterAll(async () => {
  await stopTestDb();
});

beforeEach(async () => {
  await clearCollections();
});

describe("Key API endpoints", () => {
  test("GET /health returns UP when the test DB is connected", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("UP");
  });

  test("GET /api/public/patients/stats returns worker counts", async () => {
    const res = await request(app).get("/api/public/patients/stats");
    expect(res.status).toBe(200);
    expect(typeof res.body.totalWorkers).toBe("number");
    expect(res.body.formsAutoFilled).toBe(22);
  });

  test("GET /api/auth/me returns 401 when logged out", async () => {
    const res = await request(app).get("/api/auth/me");
    expect(res.status).toBe(401);
  });

  test("login succeeds with good details", async () => {
    await createClinicAdmin();
    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "admin@test.clinic", password: "TestAdmin@2026" });

    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.email).toBe("admin@test.clinic");
  });

  test("login fails with bad details", async () => {
    await createClinicAdmin();
    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "admin@test.clinic", password: "WrongPass@999" });

    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/invalid email or password/i);
  });

  test("patient create and list routes work for a logged-in admin", async () => {
    await createClinicAdmin();
    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: "admin@test.clinic", password: "TestAdmin@2026" });
    const token = login.body.token;

    const createRes = await request(app)
      .post("/api/patients")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "List Me", age: 28, gender: "Female" });
    expect(createRes.status).toBe(201);

    const listRes = await request(app)
      .get("/api/patients")
      .set("Authorization", `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body.patients)).toBe(true);
    expect(listRes.body.patients.some((p) => p.patientId === createRes.body.patientId)).toBe(true);
  });
});
