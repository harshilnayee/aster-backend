const Patient = require("../models/Patient");
const { isPublicToken } = require("../utils/publicToken");

// Photos are stored either as R2 https URLs or inline image data URLs; anything else (e.g. PDFs) is not shown
const PHOTO_RE = /^(https:\/\/|data:image\/(jpeg|jpg|png|webp);base64,)/i;

function pickText(...values) {
  for (const v of values) {
    const s = String(v || "").trim();
    if (s) return s;
  }
  return "";
}

function fitnessStatus(raw) {
  const value = String(raw || "").toLowerCase();
  if (value.includes("unfit")) return "unfit";
  if (value.includes("fit")) return "fit";
  return "pending";
}

/**
 * Public worker card behind the ID card QR.
 * GET /api/public/card/:publicToken
 * Only name, photo, company and fitness. No patientId lookup, no medical detail.
 */
async function getPublicCard(req, res, next) {
  try {
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex, nofollow");

    const token = String(req.params.publicToken || "").trim().toLowerCase();
    if (!isPublicToken(token)) {
      return res.status(404).json({ message: "Card not found" });
    }

    const patient = await Patient.findOne({ publicToken: token })
      .select("name surname company photo forms.postMedical.data.fitStatus forms.postMedical.data.employmentTill")
      .lean();

    if (!patient) {
      return res.status(404).json({ message: "Card not found" });
    }

    const post = patient.forms?.postMedical?.data || {};
    const photo = String(patient.photo || "");

    return res.status(200).json({
      name: [patient.name, patient.surname].filter(Boolean).join(" ").trim(),
      photo: PHOTO_RE.test(photo) ? photo : "",
      company: patient.company || "",
      fitness: {
        status: fitnessStatus(post.fitStatus),
        validTill: pickText(post.employmentTill)
      }
    });
  } catch (error) {
    console.error("getPublicCard error:", error.message);
    next(error);
  }
}

module.exports = { getPublicCard };
