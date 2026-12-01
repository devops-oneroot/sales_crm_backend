const express = require("express");
const mailer = require("../services/leadAutoMailer");

const router = express.Router();

/** GET /api/lead-auto-email/status → switch, per-day limit, sent today, and the due leads. */
router.get("/status", async (_req, res) => {
  try {
    res.json(await mailer.getStatus());
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/** PATCH /api/lead-auto-email/settings { enabled?, perDay? } — admins only. */
router.patch("/settings", async (req, res) => {
  try {
    if (!req.isAdmin) return res.status(403).json({ message: "Only admins can change this" });
    await mailer.setConfig(req.body || {}, req.userName || "");
    res.json(await mailer.getStatus());
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

module.exports = router;
