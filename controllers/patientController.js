const mongoose = require("mongoose");
const Patient = require("../models/Patient");
const AuditLog = require("../models/AuditLog");
const { generatePatientId, generatePatientIdsBatch } = require("../utils/patientId");
const { encrypt, decrypt } = require("../utils/encryption");
const { deleteFromR2 } = require("../utils/r2");
const { listCompletedForms } = require("../utils/publicCardForms");
const { clinicScopeFilter } = require("../utils/tenant");

function escapeRegex(str) {
  if (!str) return "";
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Short-lived directory cache. Company lists and dashboard counts scan the whole clinic. */
const directoryCache = new Map();
const COMPANIES_TTL_MS = 60 * 1000;
const STATS_TTL_MS = 20 * 1000;

function directoryCacheKey(prefix, scope) {
  return `${prefix}:${JSON.stringify(scope || {})}`;
}

function readDirectoryCache(key, ttl) {
  const hit = directoryCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > ttl) {
    directoryCache.delete(key);
    return null;
  }
  return hit.value;
}

function writeDirectoryCache(key, value) {
  directoryCache.set(key, { at: Date.now(), value });
}

function invalidatePatientDirectoryCache() {
  directoryCache.clear();
}

function foldCompanyNames(raw) {
  const companyMap = new Map();
  (raw || []).forEach((c) => {
    const trimmed = String(c || "").trim();
    if (!trimmed) return;
    const normKey = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!normKey) return;
    if (!companyMap.has(normKey)) {
      companyMap.set(normKey, trimmed);
    } else {
      const existing = companyMap.get(normKey);
      if (trimmed === trimmed.toUpperCase() && existing !== existing.toUpperCase()) {
        companyMap.set(normKey, trimmed);
      }
    }
  });
  return Array.from(companyMap.values()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

function foldDistinctLabels(raw) {
  const map = new Map();
  (raw || []).forEach((value) => {
    const trimmed = String(value || "").trim();
    if (!trimmed || trimmed === "0" || trimmed.length < 2) return;
    if (/^n\/?a$/i.test(trimmed)) return;
    const normKey = trimmed.toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!normKey || map.has(normKey)) return;
    map.set(normKey, trimmed);
  });
  return Array.from(map.values()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

/** List rows need a present/missing flag, never the signature image bytes. */
function buildPatientListProject() {
  const project = {
    _id: 0,
    patientId: 1,
    name: 1,
    age: 1,
    gender: 1,
    mobile: 1,
    employeeCode: 1,
    company: 1,
    whatsappRemindersSent: 1,
    updatedAt: 1,
    createdAt: 1,
    fatherName: 1,
    department: 1,
    address: 1,
    signature: {
      $cond: [
        { $eq: [{ $ifNull: ["$signature", ""] }, ""] },
        "",
        "present"
      ]
    },
    "forms.postMedical.data.fitStatus": 1
  };
  ACTIVE_FORM_KEYS.forEach((f) => {
    project[`forms.${f}.savedAt`] = 1;
    project[`forms.${f}.isDraft`] = 1;
  });
  return project;
}

/**
 * Distinct company names for import / filter dropdowns
 * GET /api/patients/companies
 */
async function listCompanies(req, res, next) {
  try {
    const scope = clinicScopeFilter(req);
    const cacheKey = directoryCacheKey("companies", scope);
    const cached = readDirectoryCache(cacheKey, COMPANIES_TTL_MS);
    if (cached) {
      res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
      return res.status(200).json(cached);
    }

    const [rawCompanies, addressDocs, rawOcc, rawDept] = await Promise.all([
      Patient.distinct("company", {
        ...scope,
        company: { $nin: [null, ""] }
      }),
      Patient.find({
        ...scope,
        company: { $nin: [null, ""] },
        companyAddress: { $nin: [null, ""] }
      })
        .select("company companyAddress")
        .sort({ updatedAt: -1 })
        .limit(300)
        .lean(),
      Patient.distinct("occupation", {
        ...scope,
        occupation: { $nin: [null, "", "0", "N/A", "NA"] }
      }),
      Patient.distinct("department", {
        ...scope,
        department: { $nin: [null, "", "0", "N/A", "NA"] }
      })
    ]);

    const companies = foldCompanyNames(rawCompanies);

    const companyAddressMap = {};
    for (const doc of addressDocs) {
      const cName = String(doc.company || "").trim();
      const cAddr = String(doc.companyAddress || "").trim();
      if (cName && cAddr && !companyAddressMap[cName]) {
        companyAddressMap[cName] = cAddr;
      }
    }

    const payload = {
      companies,
      companyAddressMap,
      occupations: foldDistinctLabels(rawOcc),
      departments: foldDistinctLabels(rawDept)
    };
    writeDirectoryCache(cacheKey, payload);

    res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
    return res.status(200).json(payload);
  } catch (error) {
    console.error("ListCompanies error:", error);
    next(error);
  }
}

/** Active form keys used for progress / pending stats (excludes placeholders). */
const ACTIVE_FORM_KEYS = [
  "preMedical", "postMedical", "eyeExam", "form33", "healthRegister", "xrayReport",
  "4-form-airport-bohw", "5-form-height-pass", "10-form-ophthal-form-6",
  "11-form-audiometry-front", "12-form-audiometry-back",
  "13-form-pft-front", "14-form-pft-back", "15-form-vaccination-front",
  "16-form-vaccination-back", "17-form-food-handler-certificate",
  "18-form-vaccine-ircs-forms-2", "19-form-ecg", "25-form-for-medical-fitness-certificate-format",
  "26-form-death-certificate", "35-form-airport-bohw-ht-front", "36-form-airport-bohw-ht-back",
  "form5"
];

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

function endOfToday() {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d;
}

/** Match registration OR any finalized form save within a time window / day. */
function activityTimeClause(from, to) {
  const range = {};
  if (from) range.$gte = from;
  if (to) range.$lte = to;
  const formClauses = ACTIVE_FORM_KEYS.map((key) => ({
    [`forms.${key}.savedAt`]: range,
    [`forms.${key}.isDraft`]: { $ne: true }
  }));
  return {
    $or: [{ createdAt: range }, ...formClauses]
  };
}

/** Patients with zero finalized active forms. */
function pendingPatientsClause() {
  return {
    $and: ACTIVE_FORM_KEYS.map((key) => ({
      $or: [
        { [`forms.${key}.savedAt`]: { $exists: false } },
        { [`forms.${key}.savedAt`]: null },
        { [`forms.${key}.isDraft`]: true }
      ]
    }))
  };
}

/**
 * Paginated patient directory (bandwidth-optimized)
 * GET /api/patients?page=1&limit=50&search=&company=&gender=&activity=&datePreset=&fromDate=&toDate=&pendingField=&pendingForm=&completedForm=&fields=ids
 *
 * Response: { patients, pagination, stats }
 * Compact forms: { [formKey]: { savedAt: true, isDraft: boolean } } — no ISO timestamps in list payloads.
 */
async function getPatients(req, res, next) {
  try {
    const {
      name,
      company,
      mobile,
      patientId,
      search,
      fromDate,
      toDate,
      formType,
      gender,
      activity,
      datePreset,
      pendingField,
      pendingForm,
      completedForm,
      fields
    } = req.query;

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;
    const idsOnly = fields === "ids";

    const baseScope = clinicScopeFilter(req);
    const filter = { ...baseScope };
    const andExtra = [];

    if (search) {
      const searchRegex = { $regex: escapeRegex(String(search).trim()), $options: "i" };
      filter.$or = [
        { name: searchRegex },
        { company: searchRegex },
        { patientId: searchRegex },
        { mobile: searchRegex },
        { employeeCode: searchRegex }
      ];
    } else {
      if (name) filter.name = { $regex: escapeRegex(name), $options: "i" };
      if (mobile) filter.mobile = { $regex: escapeRegex(mobile), $options: "i" };
      if (patientId) filter.patientId = { $regex: escapeRegex(patientId), $options: "i" };
    }

    if (company && company !== "All") {
      filter.company = { $regex: new RegExp(`^${escapeRegex(company)}$`, "i") };
    }

    if (gender && gender !== "All") {
      filter.gender = gender;
    }

    // Explicit registration date range (legacy fromDate/toDate)
    if ((fromDate || toDate) && !datePreset) {
      filter.createdAt = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setHours(0, 0, 0, 0);
        filter.createdAt.$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    // UI date presets (registration OR form activity)
    if (datePreset && datePreset !== "All") {
      const now = new Date();
      if (datePreset === "Last 30 Min") {
        andExtra.push(activityTimeClause(new Date(now.getTime() - 30 * 60 * 1000), now));
      } else if (datePreset === "Last 1 Hour") {
        andExtra.push(activityTimeClause(new Date(now.getTime() - 60 * 60 * 1000), now));
      } else if (datePreset === "Last 4 Hours") {
        andExtra.push(activityTimeClause(new Date(now.getTime() - 4 * 60 * 60 * 1000), now));
      } else if (datePreset === "Today") {
        andExtra.push(activityTimeClause(startOfToday(), endOfToday()));
      } else if (datePreset === "This Week") {
        andExtra.push(activityTimeClause(new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), now));
      } else if (datePreset === "This Month") {
        andExtra.push(activityTimeClause(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000), now));
      }
    }

    // Custom start/end date filters from UI (registration OR form saved)
    if (fromDate && toDate && datePreset) {
      // already handled via datePreset; ignore conflict
    } else if (req.query.startDate || req.query.endDate) {
      const start = req.query.startDate ? new Date(req.query.startDate) : null;
      const end = req.query.endDate ? new Date(req.query.endDate) : null;
      if (start) start.setHours(0, 0, 0, 0);
      if (end) end.setHours(23, 59, 59, 999);
      andExtra.push(activityTimeClause(start || undefined, end || undefined));
    }

    if (formType && formType !== "All") {
      filter[`forms.${formType}.savedAt`] = { $exists: true, $ne: null };
      filter[`forms.${formType}.isDraft`] = { $ne: true };
    }

    if (completedForm && completedForm !== "All") {
      filter[`forms.${completedForm}.savedAt`] = { $exists: true, $ne: null };
      filter[`forms.${completedForm}.isDraft`] = { $ne: true };
    }

    if (pendingForm && pendingForm !== "All") {
      andExtra.push({
        $or: [
          { [`forms.${pendingForm}.savedAt`]: { $exists: false } },
          { [`forms.${pendingForm}.savedAt`]: null },
          { [`forms.${pendingForm}.isDraft`]: true }
        ]
      });
    }

    if (activity === "Pending") {
      andExtra.push(pendingPatientsClause());
    } else if (activity === "RegisteredToday") {
      filter.createdAt = { $gte: startOfToday(), $lte: endOfToday() };
    } else if (activity === "ProcessedToday") {
      andExtra.push({
        $or: ACTIVE_FORM_KEYS.map((key) => ({
          [`forms.${key}.savedAt`]: { $gte: startOfToday(), $lte: endOfToday() },
          [`forms.${key}.isDraft`]: { $ne: true }
        }))
      });
    }

    if (pendingField && pendingField !== "All") {
      if (pendingField === "Signature") {
        andExtra.push({
          $or: [{ signature: { $exists: false } }, { signature: null }, { signature: "" }]
        });
      } else if (pendingField === "FatherName") {
        andExtra.push({
          $or: [{ fatherName: { $exists: false } }, { fatherName: null }, { fatherName: "" }]
        });
      } else if (pendingField === "Gender") {
        andExtra.push({
          $or: [{ gender: { $exists: false } }, { gender: null }, { gender: "" }, { gender: "Not Specified" }]
        });
      } else if (pendingField === "Mobile") {
        andExtra.push({
          $or: [{ mobile: { $exists: false } }, { mobile: null }, { mobile: "" }]
        });
      } else if (pendingField === "Department") {
        andExtra.push({
          $or: [{ department: { $exists: false } }, { department: null }, { department: "" }]
        });
      } else if (pendingField === "Company") {
        andExtra.push({
          $or: [{ company: { $exists: false } }, { company: null }, { company: "" }]
        });
      } else if (pendingField === "Address") {
        andExtra.push({
          $or: [{ address: { $exists: false } }, { address: null }, { address: "" }]
        });
      }
    }

    if (andExtra.length) {
      filter.$and = [...(filter.$and || []), ...andExtra];
    }

    if (idsOnly) {
      const rows = await Patient.find(filter)
        .select({ patientId: 1, _id: 0 })
        .sort({ updatedAt: -1 })
        .limit(5000)
        .lean();
      return res.status(200).json({
        patientIds: rows.map((r) => r.patientId).filter(Boolean),
        total: rows.length
      });
    }

    const statsKey = directoryCacheKey("stats", baseScope);
    let stats = readDirectoryCache(statsKey, STATS_TTL_MS);
    const todayStart = startOfToday();
    const todayEnd = endOfToday();

    const [patients, filteredTotal, freshStats] = await Promise.all([
      Patient.aggregate([
        { $match: filter },
        { $sort: { updatedAt: -1 } },
        { $skip: skip },
        { $limit: limit },
        { $project: buildPatientListProject() }
      ]),
      Patient.countDocuments(filter),
      stats
        ? Promise.resolve(stats)
        : Promise.all([
            Patient.countDocuments(baseScope),
            Patient.countDocuments({ ...baseScope, ...pendingPatientsClause() }),
            Patient.countDocuments({
              ...baseScope,
              $or: ACTIVE_FORM_KEYS.map((key) => ({
                [`forms.${key}.savedAt`]: { $gte: todayStart, $lte: todayEnd },
                [`forms.${key}.isDraft`]: { $ne: true }
              }))
            })
          ]).then(([total, pending, processedToday]) => {
            const next = { total, pending, processedToday };
            writeDirectoryCache(statsKey, next);
            return next;
          })
    ]);
    stats = freshStats;

    // Compact payload: drop heavy signature blobs + ISO form timestamps
    for (const p of patients) {
      p.signature = p.signature ? "present" : "";
      if (p.forms && typeof p.forms === "object") {
        const compact = {};
        for (const key of Object.keys(p.forms)) {
          const entry = p.forms[key];
          if (!entry || !entry.savedAt) continue;
          if (key === "postMedical" && entry.data?.fitStatus) {
            compact[key] = {
              savedAt: true,
              isDraft: entry.isDraft === true,
              data: { fitStatus: entry.data.fitStatus }
            };
          } else {
            compact[key] = {
              savedAt: true,
              isDraft: entry.isDraft === true
            };
          }
        }
        p.forms = compact;
      }
    }

    res.setHeader("Cache-Control", "private, no-store");
    return res.status(200).json({
      patients,
      pagination: {
        page,
        limit,
        total: filteredTotal,
        totalPages: Math.max(1, Math.ceil(filteredTotal / limit))
      },
      stats
    });
  } catch (error) {
    console.error("GetPatients error:", error);
    next(error);
  }
}

/**
 * Register a new patient
 * POST /api/patients
 */
async function createPatient(req, res, next) {
  try {
    const { name, age, gender, mobile, employeeCode, company, address, companyAddress, photo, signature, fatherName, occupation,
      dob, surname, city, state, pincode, govIdType, govIdNumber, bloodGroup, email,
      department, employmentType, contractingAgency, diet, knownHabit,
      pulse, bp, respiratoryRate, height, weight, temperature } = req.body;

    if (!name || !age || !gender) {
      return res.status(400).json({ message: "Name, age, and gender are required fields" });
    }

    // Auto-generate the unique Patient ID safely
    const patientIdString = await generatePatientId();

    const cleanPulse = pulse ? String(pulse).trim() : "";
    const cleanBp = bp ? String(bp).trim() : "";
    const cleanRR = respiratoryRate ? String(respiratoryRate).trim() : "";
    const cleanHeight = height ? String(height).trim() : "";
    const cleanWeight = weight ? String(weight).trim() : "";
    const cleanTemp = temperature ? String(temperature).trim() : "";

    const patient = new Patient({
      patientId: patientIdString,
      name,
      age,
      gender,
      mobile,
      employeeCode,
      company: company || "",
      address,
      companyAddress,
      photo,
      signature,
      fatherName,
      occupation,
      dob,
      surname,
      city,
      state,
      pincode,
      govIdType,
      govIdNumber: encrypt(govIdNumber),
      bloodGroup,
      email,
      department,
      employmentType,
      contractingAgency,
      diet,
      knownHabit,
      pulse: cleanPulse,
      bp: cleanBp,
      respiratoryRate: cleanRR,
      height: cleanHeight,
      weight: cleanWeight,
      temperature: cleanTemp,
      forms: {
        "1-form-personal-details": {
          savedAt: new Date(),
          savedBy: req.user._id,
          data: {
            pulse: cleanPulse,
            bp: cleanBp,
            respiratoryRate: cleanRR,
            height: cleanHeight,
            weight: cleanWeight,
            temperature: cleanTemp
          }
        }
      },
      createdBy: req.user._id,
      clinicId: req.user.clinicId ?? null  // stamp the patient with the creating user's clinic
    });

    const savedPatient = await patient.save();
    invalidatePatientDirectoryCache();

    // Log the action
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "patient_created",
      patientId: patientIdString,
      details: `Created patient record for ${name} (${gender}, age ${age})`
    });

    const out = savedPatient.toObject();
    out.govIdNumber = decrypt(out.govIdNumber);
    // Keep real signature base64 data URL so client and PDF generators have it immediately
    delete out.photo;

    return res.status(201).json(out);
  } catch (error) {
    console.error("CreatePatient error:", error);
    next(error);
  }
}

/**
 * Get a single patient profile by ObjectId or patientId string
 * GET /api/patients/:id
 */
async function getPatient(req, res, next) {
  try {
    const { id } = req.params;

    // Search by ObjectId if valid, otherwise search by unique patientId string
    // Always scope to the calling user's clinic (tenantFilter may be unset without middleware)
    const scope = clinicScopeFilter(req);
    const query = mongoose.Types.ObjectId.isValid(id)
      ? { _id: id, ...scope }
      : { patientId: id, ...scope };

    // lean + minimal populate — avoid heavy savedBy joins on every form open
    const patient = await Patient.findOne(query)
      .select("-__v")
      .populate("createdBy", "name email role")
      .populate("files.uploadedBy", "name")
      .lean();

    if (!patient) {
      return res.status(404).json({ message: "Patient record not found" });
    }

    patient.govIdNumber = decrypt(patient.govIdNumber);

    // Employees only see forms they are allowed to access
    if (
      req.user?.role === "employee" &&
      patient.forms &&
      typeof patient.forms === "object"
    ) {
      const allowed = new Set(req.user.formAccess || []);
      const filtered = {};
      for (const [key, value] of Object.entries(patient.forms)) {
        if (allowed.has(key)) filtered[key] = value;
      }
      patient.forms = filtered;
    }

    return res.status(200).json(patient);
  } catch (error) {
    console.error("GetPatient error:", error);
    next(error);
  }
}

/**
 * Update patient demographic info
 * PUT /api/patients/:id
 */
async function updatePatient(req, res, next) {
  try {
    const { id } = req.params;
    const { name, age, gender, mobile, employeeCode, company, address, companyAddress, photo, signature, fatherName, occupation,
      dob, surname, city, state, pincode, govIdType, govIdNumber, bloodGroup, email,
      department, employmentType, contractingAgency, diet, knownHabit,
      pulse, bp, respiratoryRate, height, weight, temperature } = req.body;

    const scope = clinicScopeFilter(req);

    const query = mongoose.Types.ObjectId.isValid(id)
      ? { _id: id, ...scope }
      : { patientId: id, ...scope };

    const patient = await Patient.findOne(query);
    if (!patient) {
      return res.status(404).json({ message: "Patient record not found" });
    }

    // Update allowable fields
    if (name !== undefined) patient.name = name;
    if (age !== undefined) patient.age = age;
    if (gender !== undefined) patient.gender = gender;
    if (mobile !== undefined) patient.mobile = mobile;
    if (employeeCode !== undefined) patient.employeeCode = employeeCode;
    if (company !== undefined) patient.company = company;
    if (address !== undefined) patient.address = address;
    if (companyAddress !== undefined) patient.companyAddress = companyAddress;
    if (photo !== undefined) patient.photo = photo;
    if (signature !== undefined) patient.signature = signature;
    if (fatherName !== undefined) patient.fatherName = fatherName;
    if (occupation !== undefined) patient.occupation = occupation;
    if (dob !== undefined) patient.dob = dob;
    if (surname !== undefined) patient.surname = surname;
    if (city !== undefined) patient.city = city;
    if (state !== undefined) patient.state = state;
    if (pincode !== undefined) patient.pincode = pincode;
    if (govIdType !== undefined) patient.govIdType = govIdType;
    if (govIdNumber !== undefined) patient.govIdNumber = encrypt(govIdNumber);
    if (bloodGroup !== undefined) patient.bloodGroup = bloodGroup;
    if (email !== undefined) patient.email = email;
    if (department !== undefined) patient.department = department;
    if (employmentType !== undefined) patient.employmentType = employmentType;
    if (contractingAgency !== undefined) patient.contractingAgency = contractingAgency;
    if (diet !== undefined) patient.diet = diet;
    if (knownHabit !== undefined) patient.knownHabit = knownHabit;
    if (pulse !== undefined) patient.pulse = String(pulse).trim();
    if (bp !== undefined) patient.bp = String(bp).trim();
    if (respiratoryRate !== undefined) patient.respiratoryRate = String(respiratoryRate).trim();
    if (height !== undefined) patient.height = String(height).trim();
    if (weight !== undefined) patient.weight = String(weight).trim();
    if (temperature !== undefined) patient.temperature = String(temperature).trim();
    if (pulse !== undefined || bp !== undefined || respiratoryRate !== undefined || height !== undefined || weight !== undefined || temperature !== undefined) {
      if (!patient.forms) patient.forms = {};
      if (!patient.forms["1-form-personal-details"]) {
        patient.forms["1-form-personal-details"] = { savedAt: new Date(), data: {} };
      }
      patient.forms["1-form-personal-details"].data = {
        ...patient.forms["1-form-personal-details"].data,
        ...(pulse !== undefined ? { pulse: String(pulse).trim() } : {}),
        ...(bp !== undefined ? { bp: String(bp).trim() } : {}),
        ...(respiratoryRate !== undefined ? { respiratoryRate: String(respiratoryRate).trim() } : {}),
        ...(height !== undefined ? { height: String(height).trim() } : {}),
        ...(weight !== undefined ? { weight: String(weight).trim() } : {}),
        ...(temperature !== undefined ? { temperature: String(temperature).trim() } : {})
      };
      patient.markModified("forms");
    }

    const updatedPatient = await patient.save();
    invalidatePatientDirectoryCache();

    // Log the action
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "patient_updated",
      patientId: patient.patientId,
      details: `Updated patient details: ${Object.keys(req.body).join(", ")}`
    });

    // Return demographics only — avoid shipping full forms payload after a simple edit
    const slim = updatedPatient.toObject();
    delete slim.forms;
    delete slim.files;
    slim.govIdNumber = decrypt(slim.govIdNumber);
    return res.status(200).json(slim);
  } catch (error) {
    console.error("UpdatePatient error:", error);
    next(error);
  }
}


/**
 * Bulk create patients and return count and IDs
 * POST /api/patients/bulk (new implementation)
 */
async function bulkCreatePatients(req, res, next) {
  try {
    const { patients } = req.body;

    if (!patients || !Array.isArray(patients) || patients.length === 0) {
      return res.status(400).json({ message: "An array of patients is required in the 'patients' property." });
    }

    const validRecords = patients.filter((p) => {
      const n = String(p.name || "").trim();
      const s = String(p.surname || "").trim();
      return Boolean(n || s);
    });
    if (validRecords.length === 0) {
      return res.status(400).json({ message: "No valid patient records to insert." });
    }

    // Atomically generate all required patient IDs in a single batch query
    const patientIds = await generatePatientIdsBatch(validRecords.length);
    const createdPatients = [];

    validRecords.forEach((p, idx) => {
      const { name, age, gender, mobile, employeeCode, company, address, fatherName, surname, occupation, govIdType, govIdNumber,
        dob, city, state, pincode, department, dateOfJoining, companyAddress } = p;
      const patientId = patientIds[idx];
      const resolvedName = String(name || "").trim() || String(surname || "").trim();
      const ageNum = Number(age);
      const hasAge = Number.isFinite(ageNum) && ageNum > 0;

      createdPatients.push({
        patientId,
        name: resolvedName,
        ...(hasAge ? { age: ageNum } : {}),
        gender: gender || "Male",
        mobile,
        employeeCode,
        company: company || "",
        address,
        fatherName,
        surname,
        occupation,
        govIdType,
        govIdNumber: govIdNumber ? encrypt(govIdNumber) : undefined,
        dob,
        dateOfJoining,
        companyAddress,
        city,
        state,
        pincode,
        department,
        createdBy: req.user._id,
        clinicId: req.user.clinicId ?? null,  // stamp bulk-created patients
        forms: {}
      });
    });

    if (createdPatients.length === 0) {
      return res.status(400).json({ message: "No valid patient records to insert." });
    }

    const saved = await Patient.insertMany(createdPatients);
    invalidatePatientDirectoryCache();

    // Create Audit Log
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "patient_created",
      details: `Bulk imported ${saved.length} patients via new endpoint`
    });

    return res.status(201).json({
      count: saved.length,
      patientIds
    });
  } catch (error) {
    console.error("BulkCreatePatients error:", error);
    next(error);
  }
}

/**
 * Bulk update existing patients by employeeCode (Excel re-import / fill forgotten fields).
 * POST /api/patients/bulk-update
 * Body: { patients: [...], fillBlanksOnly?: boolean }
 */
async function bulkUpdatePatients(req, res, next) {
  try {
    const { patients, fillBlanksOnly = true } = req.body;

    if (!patients || !Array.isArray(patients) || patients.length === 0) {
      return res.status(400).json({ message: "An array of patients is required in the 'patients' property." });
    }

    const clinicScope =
      req.user?.role === "superadmin" || !req.user?.clinicId
        ? {}
        : { clinicId: req.user.clinicId };

    const UPDATABLE = [
      "name", "surname", "fatherName", "age", "dob", "gender", "mobile",
      "company", "address", "companyAddress", "city", "state", "pincode",
      "occupation", "department", "employeeCode", "govIdType", "govIdNumber"
    ];

    const normalizeCode = (v) => String(v || "").trim().toLowerCase();
    const normalizeName = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");

    const rows = patients.filter((p) => normalizeCode(p.employeeCode) || normalizeName(p.name));
    if (rows.length === 0) {
      return res.status(400).json({
        message: "Each update row needs an Employee Code (Emp ID) or Name so we can match existing patients."
      });
    }

    const codes = [...new Set(rows.map((p) => String(p.employeeCode || "").trim()).filter(Boolean))];
    const names = [...new Set(rows.map((p) => String(p.name || "").trim()).filter(Boolean))];

    const orClauses = [];
    if (codes.length) orClauses.push({ employeeCode: { $in: codes } });
    if (names.length) orClauses.push({ name: { $in: names } });

    const existing = await Patient.find({
      $or: orClauses,
      ...(req.tenantFilter || {}),
      ...clinicScope
    }).select("_id patientId employeeCode name mobile surname fatherName govIdType govIdNumber " + UPDATABLE.join(" "));

    const byCode = new Map();
    const byNameMobile = new Map();
    const byNameSurname = new Map();
    for (const doc of existing) {
      const codeKey = normalizeCode(doc.employeeCode);
      if (codeKey && !byCode.has(codeKey)) byCode.set(codeKey, doc);
      const n = normalizeName(doc.name);
      if (n) {
        const nm = `${n}||${normalizeCode(doc.mobile)}`;
        if (!byNameMobile.has(nm)) byNameMobile.set(nm, doc);
        const ns = `${n}||${normalizeName(doc.surname)}`;
        if (!byNameSurname.has(ns)) byNameSurname.set(ns, doc);
      }
    }

    const ops = [];
    let updated = 0;
    let unchanged = 0;
    let notFound = 0;
    const notFoundCodes = [];

    for (const row of rows) {
      const codeKey = normalizeCode(row.employeeCode);
      let doc = codeKey ? byCode.get(codeKey) : null;
      if (!doc && normalizeName(row.name)) {
        const n = normalizeName(row.name);
        if (row.mobile) doc = byNameMobile.get(`${n}||${normalizeCode(row.mobile)}`);
        if (!doc && row.surname) doc = byNameSurname.get(`${n}||${normalizeName(row.surname)}`);
      }
      if (!doc) {
        notFound += 1;
        if (notFoundCodes.length < 25) {
          notFoundCodes.push(String(row.employeeCode || row.name || "").trim());
        }
        continue;
      }

      const $set = {};
      for (const field of UPDATABLE) {
        if (!(field in row)) continue;
        let nextVal = row[field];
        if (nextVal === null || nextVal === undefined) continue;
        if (typeof nextVal === "string") nextVal = nextVal.trim();
        if (nextVal === "") continue;
        if (field === "age") {
          const n = Number(nextVal);
          if (!n || Number.isNaN(n) || n <= 0) continue;
          nextVal = n;
        }
        if (field === "govIdNumber") {
          nextVal = String(nextVal).replace(/\s+/g, "");
        }

        const current = doc[field];
        const currentEmpty =
          current === null ||
          current === undefined ||
          (typeof current === "string" && current.trim() === "");

        if (fillBlanksOnly && !currentEmpty) continue;
        if (field !== "govIdNumber" && String(current ?? "") === String(nextVal)) continue;

        if (field === "govIdNumber") {
          $set.govIdNumber = encrypt(nextVal);
          if (!doc.govIdType && !row.govIdType) $set.govIdType = "Aadhaar";
          if (row.govIdType) $set.govIdType = String(row.govIdType).trim();
          continue;
        }
        if (field === "govIdType" && $set.govIdNumber) {
          $set.govIdType = nextVal;
          continue;
        }
        $set[field] = nextVal;
      }

      if (Object.keys($set).length === 0) {
        unchanged += 1;
        continue;
      }

      ops.push({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set }
        }
      });
      updated += 1;
    }

    if (ops.length > 0) {
      await Patient.bulkWrite(ops, { ordered: false });
      invalidatePatientDirectoryCache();
    }

    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "patient_updated",
      details: `Bulk update: ${updated} updated, ${unchanged} unchanged, ${notFound} not found (fillBlanksOnly=${!!fillBlanksOnly})`
    });

    return res.status(200).json({
      message: `Updated ${updated} patient(s). ${unchanged} already had values. ${notFound} Emp ID(s) not found.`,
      updated,
      unchanged,
      notFound,
      notFoundCodes
    });
  } catch (error) {
    console.error("BulkUpdatePatients error:", error);
    next(error);
  }
}

async function cleanupPatientR2Files(patient) {
  const urlsToDelete = [];
  if (patient.photo) urlsToDelete.push(patient.photo);
  if (patient.signature) urlsToDelete.push(patient.signature);
  if (patient.files && Array.isArray(patient.files)) {
    for (const file of patient.files) {
      if (file.fileUrl) urlsToDelete.push(file.fileUrl);
    }
  }

  for (const fileUrl of urlsToDelete) {
    if (typeof fileUrl !== "string" || fileUrl.startsWith("data:")) continue;
    try {
      const urlObj = new URL(fileUrl);
      const key = decodeURIComponent(urlObj.pathname.substring(1));
      if (key) {
        await deleteFromR2(key);
      }
    } catch (err) {
      console.error(`Failed to delete R2 file ${fileUrl}:`, err);
    }
  }
}

/**
 * Delete a single patient (Admin only) — also clears R2 assets.
 * DELETE /api/patients/:id
 */
async function deletePatient(req, res, next) {
  try {
    const { id } = req.params;
    const query = mongoose.Types.ObjectId.isValid(id)
      ? { $or: [{ _id: id }, { patientId: id }], ...req.tenantFilter }
      : { patientId: id, ...req.tenantFilter };

    const patient = await Patient.findOne(query);
    if (!patient) {
      return res.status(404).json({ message: "Patient record not found" });
    }

    await cleanupPatientR2Files(patient);
    await Patient.deleteOne({ _id: patient._id });
    invalidatePatientDirectoryCache();

    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "patient_deleted",
      patientId: patient.patientId,
      details: `Permanently deleted patient record for ${patient.name}`
    });

    return res.status(200).json({
      message: "Patient record deleted successfully"
    });
  } catch (error) {
    console.error("DeletePatient error:", error);
    next(error);
  }
}

async function bulkDeletePatients(req, res, next) {
  try {
    const { patientIds } = req.body;

    if (!patientIds || !Array.isArray(patientIds) || patientIds.length === 0) {
      return res.status(400).json({ message: "An array of patientIds is required." });
    }

    const scope = clinicScopeFilter(req);
    const deleteFilter = { patientId: { $in: patientIds }, ...scope };

    const patients = await Patient.find(deleteFilter);
    for (const patient of patients) {
      await cleanupPatientR2Files(patient);
    }

    const result = await Patient.deleteMany(deleteFilter);
    invalidatePatientDirectoryCache();

    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "patient_deleted",
      details: `Bulk deleted ${result.deletedCount} patients from database and cleared their associated R2 files`
    });

    return res.status(200).json({
      message: `Successfully deleted ${result.deletedCount} patients.`,
      count: result.deletedCount
    });
  } catch (error) {
    console.error("BulkDeletePatients error:", error);
    next(error);
  }
}

async function recordWhatsappReminder(req, res, next) {
  try {
    const { id } = req.params;
    const scope = clinicScopeFilter(req);
    const query = mongoose.Types.ObjectId.isValid(id)
      ? { _id: id, ...scope }
      : { patientId: id, ...scope };

    const patient = await Patient.findOne(query);
    if (!patient) {
      return res.status(404).json({ message: "Patient record not found" });
    }

    patient.whatsappRemindersSent = (patient.whatsappRemindersSent || 0) + 1;
    await patient.save();

    // Log action
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: "whatsapp_reminder_sent",
      patientId: patient.patientId,
      details: `WhatsApp reminder sent to patient ${patient.name} (Total: ${patient.whatsappRemindersSent})`
    });

    return res.status(200).json({
      message: "WhatsApp reminder recorded",
      whatsappRemindersSent: patient.whatsappRemindersSent
    });
  } catch (error) {
    console.error("RecordWhatsappReminder error:", error);
    next(error);
  }
}

function pickText(...values) {
  for (const v of values) {
    const s = String(v || "").trim();
    if (s) return s;
  }
  return "";
}

/**
 * Public QR card for workers scanning an ID without clinic login.
 * GET /api/public/patients/:id
 * Same QR URL as staff; this payload omits Aadhaar, home address, files, and signatures.
 */
async function getPublicPatientCard(req, res, next) {
  try {
    const { id } = req.params;
    if (!id || String(id).length > 40) {
      return res.status(400).json({ message: "Invalid patient ID" });
    }

    const query = mongoose.Types.ObjectId.isValid(id)
      ? { _id: id }
      : { patientId: String(id).trim() };

    const patient = await Patient.findOne(query)
      .select("patientId name surname age gender bloodGroup company department occupation employeeCode photo examinationDate forms")
      .lean();

    if (!patient) {
      return res.status(404).json({ message: "Worker record not found" });
    }

    const forms = patient.forms && typeof patient.forms === "object" ? patient.forms : {};
    const post = forms.postMedical?.data || {};
    const vax = forms["15-form-vaccination-front"]?.data || {};

    const completedForms = listCompletedForms(forms);

    return res.status(200).json({
      patientId: patient.patientId,
      name: [patient.name, patient.surname].filter(Boolean).join(" ").trim(),
      age: patient.age ?? null,
      gender: patient.gender || "",
      bloodGroup: patient.bloodGroup || "",
      company: patient.company || "",
      department: patient.department || "",
      occupation: patient.occupation || "",
      employeeCode: patient.employeeCode || "",
      photo: patient.photo && String(patient.photo).startsWith("http") ? patient.photo : "",
      examinationDate: patient.examinationDate || "",
      fitness: {
        status: pickText(post.fitStatus) || "Pending",
        validTill: pickText(post.employmentTill),
        certificateDate: pickText(post.certificateDate)
      },
      prescription: pickText(post.treatmentRecommendation),
      otherMedications: pickText(vax.q10_medicationList),
      vaccines: pickText(vax.q6_vaccineList),
      completedForms
    });
  } catch (error) {
    console.error("GetPublicPatientCard error:", error);
    next(error);
  }
}

/**
 * Get total workers/patients count for public landing page stats
 * GET /api/public/patients/stats
 */
async function getPublicStats(req, res, next) {
  try {
    const totalWorkers = await Patient.countDocuments();
    res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=120");
    return res.status(200).json({
      totalWorkers: totalWorkers || 1968,
      formsAutoFilled: 22
    });
  } catch (error) {
    console.error("GetPublicStats error:", error);
    return res.status(200).json({
      totalWorkers: 1968,
      formsAutoFilled: 22
    });
  }
}

module.exports = {
  getPatients,
  listCompanies,
  createPatient,
  getPatient,
  getPublicPatientCard,
  getPublicStats,
  updatePatient,
  bulkCreatePatients,
  bulkUpdatePatients,
  bulkDeletePatients,
  deletePatient,
  recordWhatsappReminder
};

