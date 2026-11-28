const express = require("express");
const rateLimit = require("express-rate-limit");
const patientController = require("../controllers/patientController");
const publicCardController = require("../controllers/publicCardController");

const router = express.Router();

router.use(rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please try again in a minute." }
}));

router.get("/card/:publicToken", publicCardController.getPublicCard);
router.get("/patients/stats", patientController.getPublicStats);

module.exports = router;
