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

async function loginAsAdmin() {
  await createClinicAdmin();
  const res = await request(app)
    .post("/api/auth/login")
    .send({ email: "admin@test.clinic", password: "TestAdmin@2026" });
  return res.body.token;
}

describe("Saving a patient record", () => {
  test("creates a patient and reads it back", async () => {
    const token = await loginAsAdmin();

    const createRes = await request(app)
      .post("/api/patients")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "Ravi Kumar", age: 34, gender: "Male", company: "Acme Steel" });

    expect(createRes.status).toBe(201);
    expect(createRes.body.name).toBe("Ravi Kumar");
    expect(createRes.body.patientId).toMatch(/^PT-/);

    const getRes = await request(app)
      .get(`/api/patients/${createRes.body.patientId}`)
      .set("Authorization", `Bearer ${token}`);

    expect(getRes.status).toBe(200);
    expect(getRes.body.name).toBe("Ravi Kumar");
    expect(getRes.body.age).toBe(34);
    expect(getRes.body.gender).toBe("Male");
  });

  test("rejects a patient missing required fields", async () => {
    const token = await loginAsAdmin();

    const res = await request(app)
      .post("/api/patients")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "No Age Or Gender" });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/name, age, and gender/i);
  });
});
