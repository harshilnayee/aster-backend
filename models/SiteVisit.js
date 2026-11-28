const mongoose = require("mongoose");

const RETENTION_SECONDS = 180 * 24 * 60 * 60;

const SiteVisitSchema = new mongoose.Schema({
  visitorId: {
    type: String,
    required: true,
    maxlength: 64
  },
  path: {
    type: String,
    required: true,
    maxlength: 160
  },
  device: {
    type: String,
    enum: ["mobile", "tablet", "desktop"],
    default: "desktop"
  },
  // From IP at request time — city/region/country only. Raw IP is never stored.
  city: {
    type: String,
    default: "",
    maxlength: 80
  },
  region: {
    type: String,
    default: "",
    maxlength: 80
  },
  country: {
    type: String,
    default: "",
    maxlength: 80
  },
  createdAt: {
    type: Date,
    default: Date.now
  }
});

SiteVisitSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });
SiteVisitSchema.index({ visitorId: 1, path: 1, createdAt: -1 });
SiteVisitSchema.index({ country: 1, city: 1, createdAt: -1 });

module.exports = mongoose.model("SiteVisit", SiteVisitSchema);
module.exports.RETENTION_DAYS = 180;
