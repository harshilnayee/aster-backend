const crypto = require("crypto");

const PUBLIC_TOKEN_RE = /^[a-f0-9]{32}$/;

function newPublicToken() {
  return crypto.randomBytes(16).toString("hex");
}

function isPublicToken(value) {
  return PUBLIC_TOKEN_RE.test(String(value || ""));
}

/**
 * Give a patient a card token if it has none yet, without overwriting one written concurrently.
 * Returns the token stored on the patient.
 */
async function ensurePublicToken(Patient, patientObjectId) {
  const updated = await Patient.findOneAndUpdate(
    { _id: patientObjectId, publicToken: { $not: { $type: "string" } } },
    { $set: { publicToken: newPublicToken() } },
    { new: true, projection: { publicToken: 1 } }
  ).lean();
  if (updated?.publicToken) return updated.publicToken;
  const current = await Patient.findById(patientObjectId).select("publicToken").lean();
  return current?.publicToken || "";
}

module.exports = {
  newPublicToken,
  isPublicToken,
  ensurePublicToken
};
