const { calculateAfterPulse, calculateAfterBp } = require("./afterVitals");
const { decrypt } = require("../encryption");
const { applyExportPrefsToValues } = require("./clinicExportPrefs");
const { applyFormFieldRules } = require("./formFieldRules");

/**
 * Maps client form keys → pdf-lib fill registry IDs.
 * null = not supported by fast server bulk export
 * (Post Medical is HTML-only — coordinate file is empty).
 */
const FORM_KEY_TO_FILL_ID = {
  preMedical: "1-form-personal-details",
  postMedical: "medicalExamReport",
  eyeExam: "eyeExam",
  form33: "form33",
  healthRegister: "healthRegister",
  xrayReport: "xrayReport",
  "4-form-airport-bohw": "4-form-airport-bohw",
  "5-form-height-pass": "5-form-height-pass",
  "10-form-ophthal-form-6": "10-form-ophthal-form-6",
  "11-form-audiometry-front": "11-form-audiometry-front",
  "12-form-audiometry-back": "12-form-audiometry-back",
  "13-form-pft-front": "13-form-pft-front",
  "14-form-pft-back": "14-form-pft-back",
  "15-form-vaccination-front": "15-form-vaccination-front",
  "16-form-vaccination-back": "16-form-vaccination-back",
  "17-form-food-handler-certificate": "17-form-food-handler-certificate",
  "18-form-vaccine-ircs-forms-2": "18-form-vaccine-ircs-forms-2",
  "19-form-ecg": "19-form-ecg",
  "25-form-for-medical-fitness-certificate-format": "25-form-for-medical-fitness-certificate-format",
  "26-form-death-certificate": "26-form-death-certificate",
  "35-form-airport-bohw-ht-front": "35-form-airport-bohw-ht-front",
  "36-form-airport-bohw-ht-back": "36-form-airport-bohw-ht-back",
  medicalExamReport: "medicalExamReport",
  newfrom26: "medicalExamReport",
  form5: "form5",
  "form-5-annual-health-report": "form5"
};

function formatDateDMY(val) {
  if (val === undefined || val === null || val === "") return "";
  // Native Date from Mongo lean()
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "2-digit",
      year: "numeric"
    }).format(val);
  }
  const s = String(val).trim();
  if (!s) return "";
  // Already DD/MM/YYYY
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s;
  // ISO / YYYY-MM-DD (with optional time part)
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`;
  // Full JS Date string / other parseable dates — format in IST
  try {
    const d = new Date(s);
    if (!Number.isNaN(d.getTime())) {
      return new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "2-digit",
        year: "numeric"
      }).format(d);
    }
  } catch {
    // ignore
  }
  return "";
}

function normalizeSex(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "Not Specified") return "Male";
  return s;
}

function dedupeAddress(str) {
  if (!str || typeof str !== "string") return "";
  const parts = str.split(",").map((p) => p.trim()).filter(Boolean);
  const uniqueParts = [];
  for (const part of parts) {
    if (!uniqueParts.some((u) => u.toLowerCase() === part.toLowerCase())) {
      uniqueParts.push(part);
    }
  }
  return uniqueParts.join(", ");
}

function splitAddress(fullAddress, maxLen = 45) {
  if (!fullAddress) return { residence: "", residence2: "" };
  const clean = String(fullAddress).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= 33) {
    return { residence: clean, residence2: "" };
  }

  // Balance long address into 2 visually even lines
  const idealSplitPoint = Math.ceil(clean.length / 2);
  let splitIndex = clean.indexOf(",", idealSplitPoint - 10);
  if (splitIndex !== -1 && splitIndex >= 15 && splitIndex <= clean.length - 15) {
    splitIndex = splitIndex + 1;
  } else {
    splitIndex = clean.lastIndexOf(" ", idealSplitPoint + 10);
    if (splitIndex === -1 || splitIndex < 15) {
      splitIndex = clean.indexOf(" ", idealSplitPoint);
    }
  }

  if (splitIndex !== -1 && splitIndex > 10 && splitIndex < clean.length - 5) {
    return {
      residence: clean.slice(0, splitIndex).trim(),
      residence2: clean.slice(splitIndex).trim()
    };
  }

  return {
    residence: clean.slice(0, idealSplitPoint).trim(),
    residence2: clean.slice(idealSplitPoint).trim()
  };
}

function getPatientPermanentDate(patient) {
  if (!patient) return new Date().toISOString().split("T")[0];
  const forms = patient.forms || {};

  for (const formKey of Object.keys(forms)) {
    const data = forms[formKey]?.data || {};
    const d =
      data.date ||
      data.dateTop ||
      data.examinationDate ||
      data.examDate ||
      data.regDate ||
      data.certDate ||
      data.date1;
    if (d && typeof d === "string" && d.trim()) {
      const clean = d.split("T")[0];
      if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
    }
  }

  if (patient.examinationDate && typeof patient.examinationDate === "string") {
    const clean = patient.examinationDate.split("T")[0];
    if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) return clean;
  }

  if (patient.createdAt) {
    try {
      const created = new Date(patient.createdAt).toISOString().split("T")[0];
      if (/^\d{4}-\d{2}-\d{2}$/.test(created)) return created;
    } catch {
      // ignore
    }
  }

  return new Date().toISOString().split("T")[0];
}

function getPreviousPulseAndBp(forms = {}) {
  const frontData = forms["35-form-airport-bohw-ht-front"]?.data || {};
  const airportData = forms["4-form-airport-bohw"]?.data || {};
  const preMedData = forms.preMedical?.data || {};
  const postMedData = forms.postMedical?.data || {};
  const personalData = forms["1-form-personal-details"]?.data || {};
  const htBackData = forms["36-form-airport-bohw-ht-back"]?.data || {};
  const hpData = forms["5-form-height-pass"]?.data || {};

  const pulse =
    frontData.pulse ||
    airportData.pulse ||
    preMedData.pulse ||
    postMedData.pulse ||
    personalData.pulse ||
    htBackData.beforePulseRate ||
    hpData.beforePulseRate ||
    "";

  const bp =
    frontData.bloodPressure ||
    frontData.bp ||
    airportData.bloodPressure ||
    airportData.bp ||
    preMedData.bp ||
    personalData.bp ||
    htBackData.beforeBp ||
    hpData.beforeBp ||
    "";

  return { pulse: String(pulse || ""), bp: String(bp || "") };
}

function cleanPulse(val) {
  if (!val) return "";
  const s = String(val).replace(/\/min/gi, "").trim();
  return s ? `${s} /min` : "";
}

function cleanBp(val) {
  if (!val) return "";
  const s = String(val).replace(/mmHg/gi, "").trim();
  return s ? `${s} mmHg` : "";
}

/** YES/NO/FIT stored values → "Yes" / "No" labels for PDF columns */
function yesNoLabel(val, defaultNo = true) {
  if (val === undefined || val === null || val === "") {
    return defaultNo ? "No" : "Yes";
  }
  const s = String(val).toUpperCase();
  if (s === "YES" || s === "Y" || s === "FIT" || s === "TRUE") return "Yes";
  if (s === "NO" || s === "N" || s === "UNFIT" || s === "FALSE") return "No";
  return defaultNo ? "No" : "Yes";
}

function fitStatusLabel(val) {
  if (!val) return "Yes";
  return String(val).toUpperCase() === "FIT" ? "Yes" : "No";
}

function buildHeightPassLikeValues(actualForm, patient) {
  const forms = patient.forms || {};
  const prevVitals = getPreviousPulseAndBp(forms);
  const permanentDate = getPatientPermanentDate(patient);

  const dateVal = actualForm.date || permanentDate;
  const dateStr = formatDateDMY(dateVal);

  const rawSex = String(actualForm.sex || patient.gender || "").trim().toLowerCase();
  const sexAbbrev = rawSex.startsWith("m") ? "M" : rawSex.startsWith("f") ? "F" : rawSex.toUpperCase();

  const beforePulseRate = actualForm.beforePulseRate || prevVitals.pulse || "";
  const seed = patient.patientId || patient.name || "";
  const afterPulseRate =
    actualForm.afterPulseRate || (beforePulseRate ? calculateAfterPulse(beforePulseRate, seed) : "");

  const beforeBpVal = actualForm.beforeBp || prevVitals.bp || "";
  const beforeBpParts = beforeBpVal.split("/");
  const beforeBpSys = beforeBpParts[0] ? beforeBpParts[0].trim() : "";
  const beforeBpDia = beforeBpParts[1] ? beforeBpParts[1].trim() : "";

  const afterBpVal = actualForm.afterBp || (beforeBpVal ? calculateAfterBp(beforeBpVal, seed) : "");
  const afterBpParts = afterBpVal.split("/");
  const afterBpSys = afterBpParts[0] ? afterBpParts[0].trim() : "";
  const afterBpDia = afterBpParts[1] ? afterBpParts[1].trim() : "";

  const yesNoFields = [
    "uncontrolledThoughts",
    "fearLosingControl",
    "fearFainting",
    "intenseFeelingComeDown",
    "worryUpcomingEvents",
    "palpitation",
    "dizziness",
    "chestPain",
    "shivering",
    "feelingChoking",
    "sweating",
    "nausea",
    "numbnessTugging",
    "flushes",
    "flatFoot",
    "criteriaMajorIllness",
    "criteriaEpilepsy",
    "criteriaVision",
    "criteriaAuditory",
    "criteriaLocomotor",
    "criteriaAnyOther"
  ];

  const yesDefaultFields = new Set([
    "criteriaBreathing",
    "criteriaUpperLimbs",
    "criteriaLowerLimbs",
    "criteriaStability"
  ]);

  const values = {
    date: dateStr,
    name: actualForm.name || patient.name || "",
    age: actualForm.age != null ? String(actualForm.age) : patient.age != null ? String(patient.age) : "",
    sex: sexAbbrev,
    mobileNo: actualForm.mobileNo || patient.mobile || "",
    companyName: actualForm.companyName || patient.company || "",
    idNo: actualForm.idNo || patient.employeeCode || patient.patientId || "",
    previousHistory: actualForm.previousHistory || "",
    beforePulseRate: cleanPulse(beforePulseRate),
    beforeBp: cleanBp(beforeBpVal),
    beforeBpSys,
    beforeBpDia,
    afterPulseRate: cleanPulse(afterPulseRate),
    afterBp: cleanBp(afterBpVal),
    afterBpSys,
    afterBpDia,
    fitStatus: fitStatusLabel(actualForm.fitStatus),
    remark: actualForm.remark || "",
    certifiedName: actualForm.certifiedName || patient.name || "",
    companyName2: actualForm.companyName || patient.company || "",
    fitWorkAt: actualForm.fitWorkAt || "",
    doctorName: actualForm.doctorName || "",
    doctorStamp: actualForm.doctorStamp || "",
    patientSignature: patient.signature || "",
    criteriaAnyOtherText: actualForm.criteriaAnyOtherText || ""
  };

  for (const field of yesNoFields) {
    values[field] = yesNoLabel(actualForm[field], true);
    values[`${field}Remark`] = actualForm[`${field}Remark`] || "";
  }

  for (const field of yesDefaultFields) {
    values[field] = yesNoLabel(actualForm[field], false);
    values[`${field}Remark`] = actualForm[`${field}Remark`] || "";
  }

  return values;
}

/** FORM-5 template already prints units (Years, /mmhg, /min, %, Meter). Stamp bare values only. */
function stripForm5Vital(val) {
  return String(val || "")
    .replace(/\s*\/\s*min/gi, "")
    .replace(/\s*mm\s*hg/gi, "")
    .replace(/\s*%/g, "")
    .replace(/\s*\/\s*$/g, "")
    .trim();
}

/** Printed blank is "Height (in Meter)" — convert cm (>3) to meters. */
function form5HeightMeters(val) {
  const n = parseFloat(String(val || "").replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n > 3) return (n / 100).toFixed(2);
  return String(n);
}

function buildForm5Values(actualForm, patient) {
  const forms = patient?.forms || {};
  const preMed = forms.preMedical?.data || {};
  const prevVitals = getPreviousPulseAndBp(forms);

  const rawName = actualForm.name || actualForm["name of worker"] || patient?.name || "";
  const rawAge = actualForm.age !== undefined && actualForm.age !== "" ? String(actualForm.age).replace(/\D/g, "") : (patient?.age ? String(patient.age).replace(/\D/g, "") : "");
  const rawDob = formatDateDMY(actualForm.dob || patient?.dob || "");
  const rawGender = actualForm.gender || patient?.gender || "";

  // FORM-5 stamps a single address line only (no line-2 wrap onto the Gender row)
  const rawAddress1 = [
    actualForm.address1 || actualForm["address line 1"] || patient?.address || "",
    actualForm.address2 || actualForm["address line 2"] || ""
  ].map((s) => String(s || "").trim()).filter(Boolean).join(", ");

  const rawWeight = stripForm5Vital(actualForm.weight || actualForm.wieght || patient?.weight || preMed.weight || "");
  const rawHeight = form5HeightMeters(actualForm.height || actualForm.hieght || patient?.height || preMed.height || "");
  const rawTemp = stripForm5Vital(actualForm.temperature || actualForm.temp || patient?.temperature || preMed.temperature || "");
  const rawBp = stripForm5Vital(actualForm.bp || patient?.bp || prevVitals.bp || preMed.bp || "");
  const rawPulse = stripForm5Vital(actualForm.pulse || patient?.pulse || prevVitals.pulse || preMed.pulse || "");
  const rawSpo2 = stripForm5Vital(actualForm.spo2 || patient?.spo2 || preMed.spo2 || "");
  const rawRespRate = stripForm5Vital(actualForm.respiratoryRate || actualForm["respiratory rate"] || patient?.respiratoryRate || preMed.respiratoryRate || "");

  const rawExamDate = formatDateDMY(
    actualForm.examinationDate || actualForm["examination date"] || actualForm.date || patient?.examinationDate || new Date()
  );
  const rawDate = formatDateDMY(actualForm.date || actualForm.examinationDate || patient?.examinationDate || new Date());
  const rawCompanyName = actualForm.companyName || actualForm["company name"] || patient?.company || "";
  const rawCompanyAddress = actualForm.companyAddress || actualForm["comapany address"] || patient?.companyAddress || "";

  return {
    "name of worker": rawName,
    name: rawName,
    age: rawAge,
    dob: rawDob,
    "address line 1": rawAddress1,
    address1: rawAddress1,
    "address line 2": "",
    address2: "",
    gender: rawGender,

    wieght: rawWeight,
    weight: rawWeight,
    hieght: rawHeight,
    height: rawHeight,
    temp: rawTemp,
    temperature: rawTemp,
    bp: rawBp,
    pulse: rawPulse,
    spo2: rawSpo2,
    "respiratory rate": rawRespRate,
    respiratoryRate: rawRespRate,

    "examination date": rawExamDate,
    examinationDate: rawExamDate,
    date: rawDate,
    "company name": rawCompanyName,
    companyName: rawCompanyName,
    "comapany address": rawCompanyAddress,
    companyAddress: rawCompanyAddress
  };
}

function buildAirportBohwValues(actualForm, patient) {
  const permanentDate = getPatientPermanentDate(patient);
  const dobRaw = actualForm.dob || patient.dob || "";
  const dobStr = formatDateDMY(dobRaw);
  const dateTopStr = formatDateDMY(actualForm.dateTop || permanentDate);

  const rawSerial = actualForm.certificateSerialNo || patient.patientId || "";
  const cleanSerial = rawSerial.startsWith("HT-") ? rawSerial.substring(3) : rawSerial;
  const sexVal = normalizeSex(actualForm.sex || patient.gender).toUpperCase();

  const fullAddress = dedupeAddress(actualForm.residence || patient.address || "");
  const { residence, residence2 } = splitAddress(fullAddress);

  const fmtUnit = (val, unit, stripRe) => {
    if (!val) return "";
    const n = String(val).replace(stripRe, "").trim();
    return n ? `${n} ${unit}` : String(val);
  };

  return {
    certificateSerialNo: cleanSerial,
    dateTop: dateTopStr,
    name: actualForm.name || patient.name || "",
    identificationMarks: actualForm.identificationMarks || "",
    fatherName: actualForm.fatherName || patient.fatherName || "",
    sex: sexVal,
    mobileNo: actualForm.mobileNo || patient.mobile || "",
    residence,
    residence2,
    dob: dobStr,
    aadharNo: actualForm.aadharNo || patient.govIdNumber || patient.aadharNo || "",
    height: fmtUnit(actualForm.height, "cm", /[^0-9.]/g),
    weight: fmtUnit(actualForm.weight, "kg", /[^0-9.]/g),
    bloodPressure: fmtUnit(actualForm.bloodPressure, "mmHg", /[^0-9/]/g),
    pulse: fmtUnit(actualForm.pulse, "/min", /[^0-9.]/g),
    hearing: (actualForm.hearing || "").toUpperCase(),
    refractiveError: (actualForm.refractiveError || "").toUpperCase(),
    colourVision: (actualForm.colourVision || "").toUpperCase(),
    anyDisability: (actualForm.anyDisability || "").toUpperCase(),
    armFunctionGrip: (actualForm.armFunctionGrip || "").toUpperCase(),
    legFootFunction: (actualForm.legFootFunction || "").toUpperCase(),
    varicose: (actualForm.varicose || "NO").toUpperCase(),
    seizure: (actualForm.seizure || "NO").toUpperCase(),
    vertigo: (actualForm.vertigo || "NO").toUpperCase(),
    acrophobia: (actualForm.acrophobia || "NO").toUpperCase(),
    diabetes: (actualForm.diabetes || "NO").toUpperCase(),
    stroke: (actualForm.stroke || "NO").toUpperCase(),
    heartDiseases: (actualForm.heartDiseases || "NO").toUpperCase(),
    majorIllnessOrSurgery: (actualForm.majorIllnessOrSurgery || "NO").toUpperCase(),
    symptomsVisible: (actualForm.symptomsVisible || "NO").toUpperCase(),
    othersIfAny:
      actualForm.othersIfAny && actualForm.othersIfAny !== "NA" && actualForm.othersIfAny !== "None"
        ? actualForm.othersIfAny.toUpperCase()
        : "NO REMARKS",
    remark:
      actualForm.remark && actualForm.remark !== "NA" && actualForm.remark !== "None"
        ? actualForm.remark.toUpperCase()
        : "NO REMARKS",
    residingAt: "As above ",
    fitForEmploymentIn: actualForm.fitForEmploymentIn || "",
    ascertainedAge: actualForm.ascertainedAge || "",
    fitStatus: actualForm.fitStatus || "FIT",
    reasonRefusal: actualForm.reasonRefusal || "No",
    reasonRevoked: actualForm.reasonRevoked || "Yes",
    companyName: actualForm.companyName || patient.company || "",
    patientSignature: patient.signature || "",
    doctorSignature: actualForm.doctorSignature || "",
    doctorStamp: actualForm.doctorStamp || "",
    crossAlwaysAge: "yes"
  };
}

function buildAirportBohwHtFrontValues(actualForm, patient) {
  const base = buildAirportBohwValues(actualForm, patient);
  const sexVal = normalizeSex(actualForm.sex || patient.gender);
  const isMale = sexVal.toLowerCase() === "male";
  const isFemale = sexVal.toLowerCase() === "female";

  const mobile = actualForm.mobileNo || patient.mobile || "";
  const mobileFormatted =
    mobile && !mobile.startsWith("+91") ? `+91 ${mobile}` : mobile;

  return {
    ...base,
    sex: sexVal.toUpperCase(),
    mobileNo: mobileFormatted,
    examinedPersonName: actualForm.name || patient.name || "",
    relativeName: actualForm.fatherName || patient.fatherName || "",
    employeeCode: actualForm.employeeCode || patient.employeeCode || "",
    department: actualForm.department || patient.department || "",
    designation: actualForm.designation || patient.occupation || "",
    ascertainedAge: actualForm.ascertainedAge || String(patient.age || ""),
    crossMale2: isMale ? "yes" : "",
    crossMale3: isMale ? "yes" : "",
    crossFemale2: isFemale ? "yes" : "",
    crossMale4: isMale ? "yes" : "",
    crossFemale3: isFemale ? "yes" : ""
  };
}

function applyCommonDefaults(data, patient) {
  const sexVal = normalizeSex(data.sex || patient.gender);
  if (!data.name) data.name = patient.name || "";
  if (data.age === undefined || data.age === null || data.age === "") {
    data.age = patient.age != null ? String(patient.age) : "";
  }
  if (!data.sex) data.sex = sexVal;
  if (!data.mobileNo) data.mobileNo = patient.mobile || "";
  if (!data.companyName) data.companyName = patient.company || "";
  if (!data.fatherName) data.fatherName = patient.fatherName || "";
  if (!data.patientSignature) data.patientSignature = patient.signature || "";
  if (!data.date) data.date = getPatientPermanentDate(patient);

  for (const key of ["date", "dateTop", "dob", "examinationDate", "examDate", "regDate", "certDate"]) {
    if (data[key]) data[key] = formatDateDMY(data[key]);
  }

  return data;
}

function cleanAreaName(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (/^(na|n\/a|none|-)$/i.test(s)) return "";
  if (/^s+$/i.test(s)) return "";
  return s;
}

function cleanAddressPart(val) {
  const s = String(val ?? "").trim();
  if (!s) return "";
  if (/^(na|n\/a|none|-)$/i.test(s)) return "";
  return s;
}

function addressPartFromForm(formVal, patientVal) {
  const fromForm = cleanAddressPart(formVal);
  if (fromForm) return fromForm;
  return cleanAddressPart(patientVal);
}

function fullWorkerName(actualForm, patient) {
  const name = String(actualForm?.name || patient?.name || "").trim();
  const surname = String(actualForm?.surname || patient?.surname || "").trim();
  if (!surname) return name;
  if (name.toLowerCase().endsWith(surname.toLowerCase())) return name;
  return `${name} ${surname}`.trim();
}

/** Form 32: Surname + given name + father's name */
function form32WorkerName(actualForm, patient) {
  const surname = String(actualForm?.surname || patient?.surname || "").trim();
  let given = String(patient?.name || "").trim();
  if (!given) {
    given = String(actualForm?.name || "").trim();
  }
  if (surname && given.toLowerCase().endsWith(surname.toLowerCase())) {
    given = given.slice(0, given.length - surname.length).trim();
  }
  // Form name may have been prefilled as "NAME SURNAME" — strip leading surname too
  if (surname && given.toLowerCase().startsWith(surname.toLowerCase() + " ")) {
    given = given.slice(surname.length).trim();
  }
  if (surname) {
    const surnameWords = surname.toLowerCase().split(/\s+/);
    let givenWords = given.split(/\s+/);
    while (givenWords.length > 0 && surnameWords.includes(givenWords[0].toLowerCase())) {
      givenWords.shift();
    }
    given = givenWords.join(" ");
  }
  const father = String(
    actualForm?.fatherName || actualForm?.fatherHusbandName || patient?.fatherName || ""
  ).trim();
  return [surname, given, father].filter(Boolean).join(" ").replace(/\s+/g, " ");
}

function splitAddress3(fullAddress) {
  if (!fullAddress) return { line1: "", line2: "", line3: "" };
  const clean = String(fullAddress).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= 33) return { line1: clean, line2: "", line3: "" };
  const parts = [];
  let remaining = clean;
  while (remaining.length > 0 && parts.length < 3) {
    if (remaining.length <= 33) {
      parts.push(remaining.trim());
      break;
    }
    let idx = remaining.lastIndexOf(",", 33);
    if (idx < 10) idx = remaining.lastIndexOf(" ", 33);
    if (idx < 10) idx = 33;
    parts.push(remaining.slice(0, idx).trim());
    remaining = remaining.slice(idx).replace(/^[\s,]+/, "").trim();
  }
  return { line1: parts[0] || "", line2: parts[1] || "", line3: parts[2] || "" };
}

function form33WorkerName(actualForm, patient) {
  return fullWorkerName(actualForm, patient);
}

function buildForm33Values(actualForm, patient) {
  const fullAddress = addressPartFromForm(actualForm.residence, patient.address);
  const deduped = dedupeAddress(fullAddress);
  const { line1: r1, line2: r2, line3: r3 } = splitAddress3(deduped);

  // Factory address always falls back to the patient record — older saved forms
  // stored "" before this field existed and must not blank the printed address.
  const factoryAddrRaw =
    cleanAddressPart(actualForm.factoryAddress) || cleanAddressPart(patient.companyAddress);
  const factoryClean = dedupeAddress(String(factoryAddrRaw).replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim());
  const { line1: factoryAddressLine1, line2: factoryAddressLine2, line3: factoryAddressLine3 } = splitAddress3(factoryClean);

  const isHazardous = String(actualForm.hazardousProcess || "").toLowerCase() === "yes";
  const isDangerous = String(actualForm.dangerousOperation || "").toLowerCase() === "yes";

  return {
    // Serial-number box on the new blank is used for Emp ID
    serialNumber: String(patient.employeeCode || actualForm.serialNumber || "").trim(),
    workerName: form33WorkerName(actualForm, patient),
    fatherHusbandName: String(actualForm.fatherHusbandName || patient.fatherName || "").trim(),
    gender: actualForm.sex || patient.gender || "",
    residenceLine1: r1,
    residenceLine2: r2,
    residenceLine3: r3,
    pinCode: addressPartFromForm(actualForm.pinCode, patient.pincode),
    city: addressPartFromForm(actualForm.city, patient.city),
    state: addressPartFromForm(actualForm.state, patient.state),
    dob: formatDateDMY(actualForm.dateOfBirth || patient.dob || ""),
    factoryName: actualForm.factoryName || patient.company || "",
    factoryAddressLine1,
    factoryAddressLine2,
    factoryAddressLine3,
    // Reprint "Yes / No" (whiteBg clears the pre-printed mark), then strike the unused word
    hazardousYesNo: "Yes / No",
    hazardousStrikeYes: isHazardous ? "" : "yes",
    hazardousStrikeNo: isHazardous ? "yes" : "",
    hazardousArea: cleanAreaName(actualForm.hazardousArea),
    dangerousYesNo: "Yes / No",
    dangerousStrikeYes: isDangerous ? "" : "yes",
    dangerousStrikeNo: isDangerous ? "yes" : "",
    dangerousArea: cleanAreaName(actualForm.dangerousArea),
    identificationMarks: actualForm.identificationMarks || patient.identificationMarks || "",
    examinedAge: actualForm.examinedAge || (patient.age != null ? String(patient.age) : ""),
    // Leave blank — do not auto-stamp save date/time on the certificate
    certificateDateTime: "",
    patientSignature: "",
    bottomCompanyName: actualForm.factoryName || patient.company || "",
    bottomExamDate: formatDateDMY(actualForm.bottomExamDate || ""),
    bottomSignatureDate: formatDateDMY(actualForm.bottomSignatureDate || ""),
    // Always strike this printed mark/line on the new blank
    bottomDefaultStrike: "yes"
  };
}

/**
 * Build PDF fill values matching frontend template logic.
 */
function buildHealthRegisterValues(actualForm, patient) {
  // Nature of job: keep printed options and strike only the unselected ones.
  // If "Field" is selected, overwrite the box with "Field".
  const jobNatureRaw = actualForm.jobNature ?? "";
  const jobNatureLower = String(jobNatureRaw).trim().toLowerCase();
  const normalized = jobNatureLower || "full time";
  const isField = normalized.includes("field");
  const isFull = normalized.includes("full");
  const isPart = normalized.includes("part");
  const isContractual = normalized.includes("contract");

  const selectedType = isField
    ? "field"
    : isFull
      ? "full"
      : isPart
        ? "part"
        : isContractual
          ? "contract"
          : "full";

  const natureOfJobValue = selectedType === "field" ? "Field" : "";
  const natureOfJobStrikeFullTime = selectedType === "full" || selectedType === "field" ? "" : "yes";
  const natureOfJobStrikePartTime = selectedType === "part" || selectedType === "field" ? "" : "yes";
  const natureOfJobStrikeContractual = selectedType === "contract" || selectedType === "field" ? "" : "yes";

  return {
    serialNumber: String(patient.employeeCode || actualForm.serialNumber || "").trim(),
    workerName: form32WorkerName(actualForm, patient),
    gender: actualForm.sex || patient.gender || "",
    dob: formatDateDMY(actualForm.dateOfBirth || patient.dob || ""),
    department: actualForm.departmentWorks || patient.department || "",
    hazardousProcess: String(actualForm.hazardousProcessName || "").trim().replace(/^n\/?a$/i, ""),
    dangerousProcess: String(actualForm.dangerousOperation || "").trim().replace(/^n\/?a$/i, ""),
    natureOfJob: natureOfJobValue,
    natureOfJobStrikeFullTime,
    natureOfJobStrikePartTime,
    natureOfJobStrikeContractual,
    materialsExposed: String(actualForm.rawMaterialsExposed || "").trim().replace(/^n\/?a$/i, ""),
    dateOfPosting: formatDateDMY(actualForm.dateOfPosting || patient.dateOfJoining || ""),
    dateOfLeaving: formatDateDMY(actualForm.dateOfLeaving || ""),
    reasonForLeaving: actualForm.reasonsForLeaving || "",
    examDate: formatDateDMY(actualForm.examinationDate || ""),
    signsSymptoms: String(actualForm.signsSymptoms || "").trim().replace(/^no$/i, ""),
    natureOfTests: String(actualForm.natureOfTests || "").trim(),
    // Result: keep printed "Fit / Unfit"; cross only the unused option
    resultStrikeFit: String(actualForm.result || "FIT").toUpperCase() === "UNFIT" ? "yes" : "",
    resultStrikeUnfit: String(actualForm.result || "FIT").toUpperCase() === "FIT" ? "yes" : "",
    temporaryWithdrawal:
      actualForm.result === "UNFIT" ? actualForm.withdrawalPeriod || "" : "",
    reasonForWithdrawal:
      actualForm.result === "UNFIT" ? actualForm.withdrawalReason || "" : "",
    dateDeclaredUnfit:
      actualForm.result === "UNFIT"
        ? formatDateDMY(actualForm.dateDeclaredUnfit || "")
        : "",
    dateOfFitnessCertificate: formatDateDMY(
      actualForm.dateFitnessCertificateIssued || ""
    ),
    doctorSignatureDate: formatDateDMY(
      actualForm.doctorSignatureDate
        ? String(actualForm.doctorSignatureDate).split("T")[0]
        : ""
    )
  };
}

function buildBulkFormValues(formKey, patient, prefs, fieldRules) {
  const safePatient = patient
    ? { ...patient, govIdNumber: decrypt(patient.govIdNumber) }
    : patient;
  const formEntry = safePatient?.forms?.[formKey] || {};
  const actualForm = applyFormFieldRules(formEntry.data || {}, fieldRules);

  let values;
  switch (formKey) {
    case "form33":
      values = buildForm33Values(actualForm, safePatient);
      break;
    case "healthRegister":
      values = buildHealthRegisterValues(actualForm, safePatient);
      break;
    case "5-form-height-pass":
    case "36-form-airport-bohw-ht-back":
      values = buildHeightPassLikeValues(actualForm, safePatient);
      break;
    case "4-form-airport-bohw":
      values = buildAirportBohwValues(actualForm, safePatient);
      break;
    case "35-form-airport-bohw-ht-front":
      values = buildAirportBohwHtFrontValues(actualForm, safePatient);
      break;
    case "medicalExamReport":
    case "postMedical":
    case "newfrom26":
      values = buildMedicalExamReportValues(actualForm, safePatient);
      break;
    case "form5":
    case "form-5-annual-health-report":
      values = buildForm5Values(actualForm, safePatient);
      break;
    default:
      values = applyCommonDefaults({ ...actualForm }, safePatient);
  }
  return applyFormFieldRules(applyExportPrefsToValues(values, prefs), fieldRules);
}

function buildMedicalExamReportValues(actualForm, patient) {
  const preMed = patient?.forms?.preMedical?.data || {};
  const postMed = patient?.forms?.postMedical?.data || {};
  const medExam = patient?.forms?.medicalExamReport?.data || {};
  const src = { ...postMed, ...medExam, ...actualForm };
  const pastHistoryKeys = [
    "tb",
    "jaundice",
    "asthma",
    "bronchitis",
    "accident",
    "operation",
    "bloodTransfusion",
    "cholera",
    "allergy",
    "skinDisease",
    "contagiousDisease"
  ];

  const values = {
    date: formatDateDMY(src.date || patient?.examinationDate || ""),
    name: src.name || patient?.name || "",
    gender: normalizeSex(src.gender || patient?.gender || ""),
    companyName: src.companyName || patient?.company || "",
    age: String(src.age || patient?.age || ""),
    department: src.department || patient?.department || "",
    identificationMark: src.identificationMark || patient?.identificationMark || preMed.identificationMark || "",
    bloodGroup: src.bloodGroup || patient?.bloodGroup || preMed.bloodGroup || "",
    rhType: src.rhType || "Ve",
    height: src.height || preMed.height || "",
    weight: src.weight || preMed.weight || "",
    temperature: src.temperature || preMed.temperature || "",
    pulse: src.pulse || preMed.pulse || "",
    bpSystolic: src.bpSystolic || preMed.bpSystolic || "",
    bpDiastolic: src.bpDiastolic || preMed.bpDiastolic || "",
    vaccinated: src.vaccinated || "Yes",
    rs: src.rs || "",
    cvs: src.cvs || "",
    cns: src.cns || "",
    pa: src.pa || "",
    vision: src.vision || preMed.distanceRightVision || "",
    skin: src.skin || "",
    ent: src.ent || "",
    nails: src.nails || "",
    abnormalityDetails: src.abnormalityDetails || "",
    remarks: src.remarks || "",
    signaturePhysician: "",
    doctorSignature: "",
    doctorStamp: ""
  };

  for (const key of pastHistoryKeys) {
    values[key] = String(src[key] || "").toUpperCase();
  }

  return values;
}

function resolveFillFormId(formKey) {
  if (Object.prototype.hasOwnProperty.call(FORM_KEY_TO_FILL_ID, formKey)) {
    return FORM_KEY_TO_FILL_ID[formKey];
  }
  return formKey;
}

/**
 * By default include unsaved/draft forms (patient defaults / blanks for manual work).
 * Clinic setting includeUnsavedForms=false exports only finalized saved forms.
 */
function isFormReadyForExport(formEntry, prefs) {
  if (!prefs || prefs.includeUnsavedForms !== false) return true;
  return Boolean(formEntry?.savedAt && formEntry.isDraft !== true);
}

module.exports = {
  FORM_KEY_TO_FILL_ID,
  buildBulkFormValues,
  resolveFillFormId,
  isFormReadyForExport
};
