const express = require("express");
const router = express.Router();
const analyticsController = require("../controllers/analyticsController");
const siteVisitController = require("../controllers/siteVisitController");
const { verifyToken, requireRole } = require("../middleware/auth");

// Public visit beacon — no login, no patient data
router.post("/visit", siteVisitController.recordVisit);

// All other analytics routes require auth and are restricted to Admin and Doctor
router.use(verifyToken, requireRole("admin", "doctor"));

// GET /api/analytics/summary
router.get("/summary", analyticsController.getSummary);

// GET /api/analytics/companies
router.get("/companies", analyticsController.getCompanies);

// GET /api/analytics/company/:companyName
router.get("/company/:companyName", analyticsController.getCompanyAnalytics);

module.exports = router;
