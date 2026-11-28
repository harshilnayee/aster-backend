const mongoose = require("mongoose");
const { newPublicToken } = require("../utils/publicToken");

const FormSchema = new mongoose.Schema({
  data: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  savedAt: {
    type: Date
  },
  savedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  }
}, { _id: false });

const PatientFileSchema = new mongoose.Schema({
  fileName: {
    type: String,
    required: true
  },
  fileType: {
    type: String,
    required: true
  },
  category: {
    type: String,
    required: true,
    enum: ["X-Ray", "ECG", "Lab Report", "Other"],
    default: "Other"
  },
  fileUrl: {
    type: String,
    required: true
  },
  uploadedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true
  },
  uploadedAt: {
    type: Date,
    default: Date.now
  }
});

const PatientSchema = new mongoose.Schema(
  {
    patientId: {
      type: String,
      unique: true,
      required: [true, "Patient ID is required"]
    },
    // Unguessable id for the public QR card URL (/card/:publicToken). Never derive from patientId.
    publicToken: {
      type: String,
      default: newPublicToken
    },
    name: {
      type: String,
      required: [true, "Patient name is required"],
      trim: true
    },
    age: {
      type: Number
    },
    gender: {
      type: String,
      required: [true, "Patient gender is required"],
      enum: {
        values: ["Male", "Female", "Other", "Not Specified"],
        message: "Gender must be Male, Female, Other, or Not Specified"
      },
      default: "Male"
    },
    mobile: {
      type: String,
      trim: true
    },
    employeeCode: {
      type: String,
      trim: true
    },
    company: {
      type: String,
      trim: true,
      default: ""
    },
    address: {
      type: String,
      trim: true
    },
    photo: {
      type: String // R2 public URL
    },
    signature: {
      type: String // Base64 data URL
    },
    fatherName: {
      type: String,
      trim: true
    },
    occupation: {
      type: String,
      trim: true
    },
    dob: { type: Date },
    dateOfJoining: { type: Date },
    companyAddress: { type: String, trim: true },
    surname: { type: String, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    pincode: { type: String, trim: true },
    govIdType: { type: String, trim: true },
    govIdNumber: { type: String, trim: true },
    bloodGroup: { type: String, trim: true },
    email: { type: String, trim: true },
    department: { type: String, trim: true },
    employmentType: { type: String, trim: true },
    contractingAgency: { type: String, trim: true },
    diet: { type: String, trim: true },
    knownHabit: { type: String, trim: true },
    pulse: { type: String, trim: true },
    bp: { type: String, trim: true },
    respiratoryRate: { type: String, trim: true },
    height: { type: String, trim: true },
    weight: { type: String, trim: true },
    temperature: { type: String, trim: true },
    // Permanent exam date inherited across forms (YYYY-MM-DD string)
    examinationDate: { type: String, trim: true },
    // Storage for 24 forms. Dynamic Mixed storage.
    forms: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
    },
    files: [PatientFileSchema],
    whatsappRemindersSent: {
      type: Number,
      default: 0
    },
    // Multi-tenant: which clinic this patient belongs to.
    clinicId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Clinic",
      default: null
    },
    // Flag sample/demo records created during onboarding
    isSample: {
      type: Boolean,
      default: false
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    }
  },
  {
    timestamps: true
  }
);

// Indexes to resolve read/write query latencies and avoid collection scans
PatientSchema.index({ name: 1 });
PatientSchema.index({ company: 1 });
PatientSchema.index({ mobile: 1 });
PatientSchema.index({ updatedAt: -1 });
PatientSchema.index({ createdAt: -1 });
// Multi-tenant compound index — always query by clinicId first
PatientSchema.index({ clinicId: 1, updatedAt: -1 });
PatientSchema.index({ clinicId: 1, createdAt: -1 });
PatientSchema.index({ clinicId: 1, company: 1 });
PatientSchema.index({ clinicId: 1, occupation: 1 });
PatientSchema.index({ clinicId: 1, department: 1 });
PatientSchema.index({ clinicId: 1, name: 1 });
PatientSchema.index({ clinicId: 1, mobile: 1 });
PatientSchema.index({ clinicId: 1, isSample: 1 });
PatientSchema.index(
  { publicToken: 1 },
  { unique: true, partialFilterExpression: { publicToken: { $type: "string" } } }
);

module.exports = mongoose.model("Patient", PatientSchema);
