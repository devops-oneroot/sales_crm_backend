/**
 * Background LinkedIn finder for existing leads (Apollo).
 *
 * Every 20 minutes, for a few leads that have no contact with a LinkedIn profile
 * yet, it searches Apollo (free) for import / purchasing people at the company,
 * picks the best match, reveals their LinkedIn + email (1 credit) and adds them
 * to the lead's contacts, and queues them on LinkedIn (connect, then message).
 * Each lead is tried once (Lead.linkedInLookup).
 *
 * Credits are protected by a daily cap (default 4 people queued per IST day, at most 3 credits per person) and an
 * off switch (AppSetting "leadLinkedInAuto"); runs automatically by default.
 * New leads (manual, CSV, Excel) are picked up within about a minute via nudge().
 */
const Lead = require("../models/Lead");
const AppSetting = require("../models/AppSetting");
const ApolloPerson = require("../models/ApolloPerson");
const LinkedInMessage = require("../models/LinkedInMessage");
const apollo = require("./apolloService");
const { isLinkedInProfileUrl } = require("./unipileService");

const KEY = "leadLinkedInAuto";
const BY = "Auto LinkedIn finder";
const TICK_MS = 20 * 60 * 1000;
const LEADS_PER_TICK = 5;
const MAX_REVEALS_PER_LEAD = 2;
const CREDITS_PER_PERSON = 3; // daily credit cap = people per day × this
const IST = 330 * 60 * 1000;
const SKIP_STATUSES = ["closed_lost"];
const SKIP_TAGS = ["Sample data"];

let timer = null;
let ticking = false;
let lastResult = "";
let pausedUntil = 0;

function istDayStart(now = new Date()) {
  const d = new Date(now.getTime() + IST);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST);
}

async function getConfig() {
  const v = (await AppSetting.findOne({ key: KEY }).lean())?.value || {};
  return {
    enabled: v.enabled !== false && process.env.LINKEDIN_FINDER !== "off", // on unless switched off
    perDay: Number(v.perDay) > 0 ? Number(v.perDay) : Number(process.env.APOLLO_DAILY_REVEALS) || 4,
  };
}

async function setConfig(update, by = "") {
  const next = await getConfig();
  if (update.enabled !== undefined) next.enabled = Boolean(update.enabled);
  if (update.perDay !== undefined) {
    const n = Number(update.perDay);
    if (!(Number.isInteger(n) && n >= 1 && n <= 200)) throw Object.assign(new Error("Lookups per day must be 1–200"), { status: 400 });
    next.perDay = n;
  }
  await AppSetting.updateOne({ key: KEY }, { $set: { value: next, updatedBy: by } }, { upsert: true });
  return next;
}

/** People this job put in the LinkedIn queue today (not counting cancelled ones). */
const queuedToday = () =>
  LinkedInMessage.countDocuments({ queuedBy: BY, status: { $ne: "cancelled" }, createdAt: { $gte: istDayStart() } });

/** Credits this job spent today (each reveal it made = 1 credit). */
const creditsToday = () =>
  ApolloPerson.countDocuments({ kind: "person", revealedBy: BY, createdAt: { $gte: istDayStart() } });

/** Leads still to look up: never tried, no contact with LinkedIn, has a company. */
function pendingFilter() {
  return {
    $or: [
      { "linkedInLookup.at": null },
      // Name-only attempt failed, and a website has been added since: try again.
      { "linkedInLookup.result": "none_found", "linkedInLookup.website": { $in: ["", null] }, website: { $nin: ["", null] } },
    ],
    status: { $nin: SKIP_STATUSES },
    tags: { $nin: SKIP_TAGS },
    company: { $nin: ["", null], $not: /^\s*one\s*root/i }, // never our own company
    "contacts.linkedIn": { $nin: [/linkedin\.com/i] },
  };
}

/** Higher = better person to contact about imports. */
function rank(title = "") {
  const t = title.toLowerCase();
  let s = 0;
  if (/import/.test(t)) s += 50;
  if (/procure|purchas|sourcing|buyer|supply/.test(t)) s += 30;
  if (/head|director|chief|vp|vice|manager|lead/.test(t)) s += 10;
  if (/assistant|intern|trainee|junior/.test(t)) s -= 20;
  return s;
}

const mark = (lead, result, note = "") =>
  Lead.updateOne(
    { _id: lead._id },
    { $set: { linkedInLookup: { at: new Date(), result, note, website: String(lead.website || "").trim() } } }
  );

/** Same wording as the CRM's "LinkedIn queue" button (Step 2 message after they accept). */
function linkedInMessage(name, company) {
  const first = String(name || "").split(/\s+/)[0] || "there";
  return [
    `Hi ${first},`,
    "I'm Vasanth from OneRoot. We export premium IPM grade turmeric, contract farmed from farms in Karnataka.",
    "Thank you for connecting. I'd love to explore any opportunities to work together" + (company ? ` with ${company}.` : "."),
    "Would you be open to a quick chat about your turmeric sourcing needs?",
    "",
    "Best,",
    "Vasanth",
  ].join("\n");
}

/** Put the person in the LinkedIn queue (connection request first, then the message). */
async function queueOnLinkedIn(lead, person) {
  const url = person.linkedinUrl;
  if (!isLinkedInProfileUrl(url)) return false;
  const already = await LinkedInMessage.exists({ profileUrl: url, status: { $in: ["queued", "sent", "invited", "accepted"] } });
  if (already) return false;
  await LinkedInMessage.create({
    leadId: lead._id,
    company: lead.company || person.company || "",
    contactName: person.name,
    profileUrl: url,
    text: linkedInMessage(person.name, lead.company || person.company),
    queuedBy: BY,
  });
  return true;
}

/** Look up one lead. Returns { spent: credits used, queued: added to the LinkedIn queue }. */
async function processLead(lead, budget) {
  const found = await apollo.findPeople({ website: lead.website, company: lead.company });
  let people = found.people;
  if (!apollo.domainOf(lead.website)) {
    // Name-only search is fuzzy: spend credits only on an exact company-name match.
    const key = (n) => apollo.cleanCompanyName(n).toLowerCase().replace(/[^a-z0-9]/g, "");
    const want = key(lead.company);
    people = want.length >= 4 ? people.filter((p) => key(p.company) === want) : [];
    if (!people.length) {
      await mark(lead, "none_found", `No exact match for "${lead.company}" — add the company website and it will be retried`);
      return { spent: 0, queued: false };
    }
  }
  people = [...people].sort((a, b) => rank(b.title) - rank(a.title));
  if (!people.length) {
    await mark(lead, "none_found", `No import/purchasing people found by ${found.searchedBy}`);
    return { spent: 0, queued: false };
  }
  let spent = 0;
  for (const p of people.slice(0, MAX_REVEALS_PER_LEAD)) {
    let person = p.revealed;
    if (!person) {
      if (spent >= budget) return { spent, queued: false, outOfBudget: true }; // retry this lead tomorrow
      const r = await apollo.revealPerson(p.apolloId, BY);
      person = r.person;
      if (r.charged) spent++;
    }
    if (!person.linkedinUrl) continue;
    const fresh = await Lead.findById(lead._id);
    const added = await apollo.addPersonToLead(fresh, person, "Found via Apollo (auto)");
    const queued = await queueOnLinkedIn(lead, person).catch(() => false);
    await mark(lead, added ? "added" : "already", `${person.name} — ${person.title}${queued ? " · queued on LinkedIn" : ""}`);
    return { spent, queued };
  }
  await mark(lead, "no_linkedin", "Apollo had no LinkedIn for the people found");
  return { spent, queued: false };
}

async function tick() {
  if (ticking) return { skipped: "already running" };
  ticking = true;
  try {
    const cfg = await getConfig();
    if (!cfg.enabled) return { skipped: (lastResult = "off") };
    if (!apollo.isConfigured()) return { skipped: (lastResult = "APOLLO_API_KEY not set") };
    if (Date.now() < pausedUntil) return { skipped: "paused" };
    // Goal: `perDay` good people queued a day. Credit safety net: 3 credits per person.
    let goal = cfg.perDay - (await queuedToday());
    if (goal <= 0) return { skipped: (lastResult = `today's ${cfg.perDay} people are queued`) };
    let budget = cfg.perDay * CREDITS_PER_PERSON - (await creditsToday());
    if (budget <= 0) return { skipped: (lastResult = `credit limit for today reached (${cfg.perDay * CREDITS_PER_PERSON})`) };

    const leads = await Lead.find(pendingFilter()).sort({ createdAt: -1 }).limit(LEADS_PER_TICK);
    if (!leads.length) return { skipped: (lastResult = "all leads checked") };
    const done = [];
    for (const lead of leads) {
      if (budget <= 0 || goal <= 0) break;
      try {
        const r = await processLead(lead, budget);
        budget -= r.spent;
        if (r.queued) goal--;
        if (r.outOfBudget) break;
        done.push(lead.company);
      } catch (e) {
        // Apollo / network trouble (credits, rate limit, outage): leave the lead to
        // retry later and pause. Only problems with the lead itself mark it.
        if (e.status || /^Apollo|fetch|timeout|abort/i.test(e.message) || e.name === "AbortError") {
          const hours = e.status === 429 || /credit|limit|quota/i.test(e.message) ? 6 : 1;
          pausedUntil = Date.now() + hours * 3600 * 1000;
          lastResult = `Apollo error: ${e.message} (paused ${hours}h)`;
          console.error(`[LinkedInFinder] ${lastResult}`);
          break;
        }
        await mark(lead, "error", e.message);
      }
    }
    if (done.length) lastResult = `checked ${done.join(", ")}`;
    return { checked: done };
  } finally {
    ticking = false;
  }
}

async function getStatus() {
  const cfg = await getConfig();
  const [pending, byResult, recent, today, queued] = await Promise.all([
    Lead.countDocuments(pendingFilter()),
    Lead.aggregate([{ $match: { "linkedInLookup.at": { $ne: null } } }, { $group: { _id: "$linkedInLookup.result", n: { $sum: 1 } } }]),
    Lead.find({ "linkedInLookup.at": { $ne: null } })
      .sort({ "linkedInLookup.at": -1 })
      .limit(15)
      .select("company linkedInLookup")
      .lean(),
    creditsToday(),
    queuedToday(),
  ]);
  return {
    ...cfg,
    configured: apollo.isConfigured(),
    creditsToday: today,
    creditLimit: cfg.perDay * CREDITS_PER_PERSON,
    queuedToday: queued,
    pending,
    results: Object.fromEntries(byResult.map((r) => [r._id, r.n])),
    recent: recent.map((l) => ({ leadId: String(l._id), company: l.company, ...l.linkedInLookup })),
    lastResult,
  };
}

/** A lead was just added: look it up soon instead of waiting for the next round. */
let nudgeTimer = null;
function nudge() {
  if (nudgeTimer) return; // one run covers a whole CSV import
  nudgeTimer = setTimeout(() => {
    nudgeTimer = null;
    tick().catch((e) => console.error("[LinkedInFinder] nudge failed:", e.message));
  }, 60 * 1000);
}

function startLeadLinkedInFinder() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick().catch((e) => console.error("[LinkedInFinder] tick failed:", e.message)), TICK_MS);
  console.log("[LinkedInFinder] started (every 20 min)");
}

module.exports = { getConfig, setConfig, getStatus, tick, nudge, startLeadLinkedInFinder };
