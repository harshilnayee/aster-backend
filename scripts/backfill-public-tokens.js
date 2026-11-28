/**
 * One-off migration: give every patient a random publicToken for the /card/:publicToken QR URL.
 * Safe to run more than once — patients that already have a token are left alone.
 *
 *   cd server && npm run migrate:public-tokens
 */
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const mongoose = require("mongoose");
const Patient = require("../models/Patient");
const { newPublicToken } = require("../utils/publicToken");

const BATCH = 500;

async function run() {
  if (!process.env.MONGO_URI) {
    throw new Error("MONGO_URI is not set");
  }
  await mongoose.connect(process.env.MONGO_URI);

  const missing = { publicToken: { $not: { $type: "string" } } };
  const total = await Patient.countDocuments(missing);
  console.log(`Patients without a card token: ${total}`);

  let updated = 0;
  for (;;) {
    const rows = await Patient.find(missing).select("_id").limit(BATCH).lean();
    if (rows.length === 0) break;
    const result = await Patient.bulkWrite(
      rows.map((row) => ({
        updateOne: {
          filter: { _id: row._id, ...missing },
          update: { $set: { publicToken: newPublicToken() } }
        }
      })),
      { ordered: false }
    );
    updated += result.modifiedCount;
    console.log(`Updated ${updated}/${total}`);
  }

  // createIndexes only adds missing indexes; syncIndexes would also drop indexes not in the schema
  await Patient.createIndexes();
  const left = await Patient.countDocuments(missing);
  console.log(`Done. Tokens written: ${updated}. Patients still missing a token: ${left}.`);
  await mongoose.disconnect();
}

run().catch(async (error) => {
  console.error("Backfill failed:", error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
