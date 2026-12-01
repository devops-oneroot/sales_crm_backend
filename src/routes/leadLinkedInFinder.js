const express = require("express");
const finder = require("../services/leadLinkedInFinder");

const router = express.Router();

/** GET /api/lead-linkedin-finder/status — switch, daily cap, progress, recent results. */
router.get("/status", async (_req, res) => {
  try {
    res.json(await finder.getStatus());
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

/** PATCH /api/lead-linkedin-finder/settings { enabled?, perDay? } — admins only. */
router.patch("/settings", async (req, res) => {
  try {
    if (!req.isAdmin) return res.status(403).json({ message: "Only admins can change this" });
    const cfg = await finder.setConfig(req.body || {}, req.userName || "");
    if (cfg.enabled) finder.tick().catch(() => {}); // start right away, not in 20 min
    res.json(await finder.getStatus());
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

module.exports = router;
