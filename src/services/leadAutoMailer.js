/**
 * Lead follow-up auto-mailer — no human needed.
 *
 * Every 5 minutes it reads the leads whose follow-up date is due, or that have no
 * follow-up date, and that we have never emailed, and sends each one the standard personalised outreach email
 * (same template, tracking logo, brochure and CC as the one-click send).
 *
 * Guard rails:
 *  - max N emails a day (IST day, default 4), random 20–60 min gap between sends
 *  - only in the recipient's business hours (Mon–Fri 9–17 their time)
 *  - skips placeholder / invalid / bounced / suppressed / unsubscribed addresses
 *    and companies that have already written to us
 *  - "never emailed" = no successful outbound email to that company in the CRM
 *  - only leads whose product is turmeric; closed (won / lost) leads are skipped
 *  - runs automatically (on by default); can be switched off in the CRM or with LEAD_AUTO_EMAIL=off
 */
const Lead = require("../models/Lead");
const Importer = require("../models/Importer");
const EmailMessage = require("../models/EmailMessage");
const Suppression = require("../models/Suppression");
const AppSetting = require("../models/AppSetting");
const R = require("../lib/outreachRules");
const { isPlaceholderEmail } = require("../lib/importerProvenance");
const { syncLeadToImporter, importerLinkFilter } = require("./leadImporterSync");
const { sendOneClickPersonalizedEmail, sendEmailReply } = require("./emailService");

const KEY = "leadAutoEmail";
const TICK_MS = 5 * 60 * 1000;
const MIN_GAP_MS = 20 * 60 * 1000;
const MAX_GAP_MS = 60 * 60 * 1000;
const HOURS = { startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] };
const IST = 330 * 60 * 1000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Country code (email / website ending) → time zone, for leads whose country is
// missing or "Global". Generic endings (.com, .net …) don't tell us anything.
const TLD_TZ = {
  in: "Asia/Kolkata", vn: "Asia/Ho_Chi_Minh", my: "Asia/Kuala_Lumpur", sg: "Asia/Singapore", id: "Asia/Jakarta",
  th: "Asia/Bangkok", ph: "Asia/Manila", bd: "Asia/Dhaka", np: "Asia/Kathmandu", lk: "Asia/Colombo", pk: "Asia/Karachi",
  cn: "Asia/Shanghai", hk: "Asia/Hong_Kong", tw: "Asia/Taipei", jp: "Asia/Tokyo", kr: "Asia/Seoul", ae: "Asia/Dubai",
  sa: "Asia/Riyadh", qa: "Asia/Qatar", kw: "Asia/Kuwait", om: "Asia/Muscat", bh: "Asia/Bahrain", tr: "Europe/Istanbul",
  ru: "Europe/Moscow", ua: "Europe/Kyiv", pl: "Europe/Warsaw", de: "Europe/Berlin", nl: "Europe/Amsterdam",
  be: "Europe/Brussels", fr: "Europe/Paris", es: "Europe/Madrid", pt: "Europe/Lisbon", it: "Europe/Rome",
  ch: "Europe/Zurich", at: "Europe/Vienna", dk: "Europe/Copenhagen", se: "Europe/Stockholm", no: "Europe/Oslo",
  fi: "Europe/Helsinki", gr: "Europe/Athens", ro: "Europe/Bucharest", bg: "Europe/Sofia", cz: "Europe/Prague",
  hu: "Europe/Budapest", lt: "Europe/Vilnius", lv: "Europe/Riga", ee: "Europe/Tallinn", uk: "Europe/London",
  ie: "Europe/Dublin", za: "Africa/Johannesburg", eg: "Africa/Cairo", ma: "Africa/Casablanca", ke: "Africa/Nairobi",
  ng: "Africa/Lagos", au: "Australia/Sydney", nz: "Pacific/Auckland", ca: "America/Toronto", mx: "America/Mexico_City",
  br: "America/Sao_Paulo", ar: "America/Argentina/Buenos_Aires", cl: "America/Santiago", co: "America/Bogota",
};
// Words in the address/city that give the place away.
const PLACE_TZ = [
  [/\b(hcmc|ho chi minh|saigon|hanoi|ha noi|viet ?nam|binh|da nang|hai phong)\b/i, "Asia/Ho_Chi_Minh"],
  [/\b(kuala lumpur|malaysia|selangor|penang|johor)\b/i, "Asia/Kuala_Lumpur"],
  [/\b(dhaka|bangladesh|chittagong)\b/i, "Asia/Dhaka"],
  [/\b(kathmandu|nepal)\b/i, "Asia/Kathmandu"],
  [/\b(dubai|abu dhabi|sharjah|uae)\b/i, "Asia/Dubai"],
  [/\b(india|mumbai|delhi|bengaluru|bangalore|chennai|kochi|cochin|kolkata|hyderabad|pune|ahmedabad|karnataka|kerala)\b/i, "Asia/Kolkata"],
];
const tldOf = (s) => (String(s || "").toLowerCase().match(/\.([a-z]{2})(?:[/:]|$)/) || [])[1];

/** Buyer's time zone: importer/country first, then email/website ending, address, else India. */
function timezoneFor(importer, lead, email) {
  const r = R.resolveTimezone(importer);
  if (r.source !== "default") return r.tz;
  for (const v of [email, importer.website, lead?.website]) {
    const tz = TLD_TZ[tldOf(v)];
    if (tz) return tz;
  }
  const text = [lead?.address, lead?.city, lead?.state, importer.address].filter(Boolean).join(" ");
  for (const [re, tz] of PLACE_TZ) if (re.test(text)) return tz;
  return "Asia/Kolkata"; // our own office hours — never a 3 AM send to an unknown place
}

let ticking = false;
let timer = null;
let nextAllowedAt = 0;
let lastResult = "";

function istDayStart(now = new Date()) {
  const d = new Date(now.getTime() + IST);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST);
}

async function getConfig() {
  const doc = await AppSetting.findOne({ key: KEY }).lean();
  const v = doc?.value || {};
  return {
    enabled: v.enabled !== false && process.env.LEAD_AUTO_EMAIL !== "off", // on unless switched off
    perDay: Number(v.perDay) > 0 ? Number(v.perDay) : Number(process.env.LEAD_AUTO_EMAIL_PER_DAY) || 4,
  };
}

async function setConfig(update, by = "") {
  const cur = await getConfig();
  const next = { ...cur };
  if (update.enabled !== undefined) next.enabled = Boolean(update.enabled);
  if (update.perDay !== undefined) {
    const n = Number(update.perDay);
    if (!(Number.isInteger(n) && n >= 1 && n <= 50)) throw Object.assign(new Error("Emails per day must be 1–50"), { status: 400 });
    next.perDay = n;
  }
  await AppSetting.updateOne({ key: KEY }, { $set: { value: next, updatedBy: by } }, { upsert: true });
  return next;
}

/** Emails this feature sent today (IST). */
function sentTodayCount(now = new Date()) {
  return EmailMessage.countDocuments({
    direction: "outbound",
    autoFollowUp: true,
    createdAt: { $gte: istDayStart(now) },
    status: { $nin: ["failed", "bounced"] },
  });
}

/** Leads due for follow-up that have never been emailed — with why each is/isn't sendable. */
// Only turmeric buyers get the (turmeric) outreach email.
const TURMERIC_RE = /turmeric|haldi|curcum/i;
function isTurmericLead(lead, importer) {
  // The importer's product list is what the buyer actually trades (it fills the
  // email's "sourcing of …" line), so it decides when it has entries. The lead's
  // product often just defaults to "Turmeric", so it only counts as a fallback.
  const imported = (importer?.products || []).filter(Boolean);
  const names = imported.length
    ? imported
    : [
        ...(lead?.products || []).map((p) => (typeof p === "string" ? p : p?.name)),
        lead?.product?.name,
        lead?.exportDetails?.materialType,
      ];
  return names.some((x) => TURMERIC_RE.test(String(x || "")));
}

async function findCandidates({ limit = 2000, now = new Date(), linkMissing = false } = {}) {
  // Closed leads (won or lost) are never auto-emailed.
  // Due follow-ups first (oldest date first), then leads with no follow-up date
  // (oldest added first). Never-emailed / turmeric checks below decide the rest.
  const leads = await Lead.find({
    $or: [{ followUpDate: { $lte: now } }, { followUpDate: null }],
    status: { $nin: ["closed_lost", "closed_won"] },
  })
    .sort({ followUpDate: -1, createdAt: 1 })
    .limit(limit)
    // Only what the checks and the card need — full lead documents are large.
    .select(
      "company name contactPerson email emails contacts.email contacts.name products product exportDetails.materialType followUpDate status createdAt address city state website country"
    )
    .lean();
  if (!leads.length) return [];

  // Everything below is loaded in bulk (a few queries, not several per lead).
  const ids = leads.map((l) => l._id);
  const importers = await Importer.find({
    $or: [
      { linked_lead_id: { $in: ids } },
      { source_url: { $in: ids.map((id) => `manual://lead/${id}`) }, linked_lead_id: { $exists: false } },
    ],
  });
  const impByLead = new Map();
  for (const imp of importers) {
    const leadId = imp.linked_lead_id ? String(imp.linked_lead_id) : String(imp.source_url || "").replace("manual://lead/", "");
    if (!impByLead.has(leadId)) impByLead.set(leadId, imp);
  }

  const out = [];
  for (const lead of leads) {
    const row = { lead, importer: impByLead.get(String(lead._id)) || null, email: "", reason: "" };
    out.push(row);
    const leadEmail = String(lead.email || lead.contacts?.find((c) => c.email)?.email || lead.emails?.[0] || "");
    row.email = String(row.importer?.email || leadEmail).trim().toLowerCase();
    if (!row.email || !EMAIL_RE.test(row.email)) { row.reason = "No email address"; continue; }
    if (isPlaceholderEmail(row.email)) { row.reason = "Placeholder email"; continue; }
    if (/@oneroot\.(farm|in|com)$/i.test(row.email)) { row.reason = "Our own email address"; continue; }
    if (!isTurmericLead(lead, row.importer)) { row.reason = "Product is not turmeric"; continue; }
    if (!row.importer) {
      if (!linkMissing) { row.reason = "No importer record yet"; continue; } // the send round tries to create it
      // Not mirrored yet — create its importer so the email is logged and tracked.
      const full = await Lead.findById(lead._id); // the sync needs the full document
      if (full) await syncLeadToImporter(full, { force: true }).catch(() => {});
      row.importer = await Importer.findOne(importerLinkFilter(lead._id));
      if (!row.importer) { row.reason = "Could not link to an importer record"; continue; }
    }
    const imp = row.importer;
    if (imp.unsubscribed) row.reason = "Unsubscribed";
    else if (imp.bounce_detected_at || imp.email_status === "invalid") row.reason = "Email bounced / invalid";
    else if (imp.reply_detected_at) row.reason = "Already replied";
  }

  // Suppression list and email history, each in one query.
  const open = out.filter((r) => !r.reason);
  const emails = open.map((r) => r.email);
  const suppressed = new Set(
    (await Suppression.find({ email: { $in: [...emails, ...emails.map((e) => "@" + e.split("@")[1])] } }).select("email").lean()).map(
      (x) => x.email
    )
  );
  const impIds = open.filter((r) => r.importer).map((r) => r.importer._id);
  const history = await EmailMessage.aggregate([
    {
      $match: {
        importerId: { $in: impIds },
        $or: [{ direction: "inbound" }, { direction: "outbound", status: { $nin: ["failed", "bounced"] } }],
      },
    },
    { $group: { _id: "$importerId", inbound: { $max: { $eq: ["$direction", "inbound"] } } } },
  ]);
  const hist = new Map(history.map((h) => [String(h._id), h.inbound]));
  for (const r of open) {
    if (suppressed.has(r.email) || suppressed.has("@" + r.email.split("@")[1])) { r.reason = "On suppression list"; continue; }
    if (r.importer && hist.has(String(r.importer._id))) r.reason = hist.get(String(r.importer._id)) ? "Already replied" : "Already emailed";
  }
  return out;
}


// ------------------------------------------------------------------ follow-up steps
//
// Step 1 = the intro email. If the buyer hasn't replied:
//   Step 2 (follow-up)  FOLLOWUP_DAYS after step 1, in the same thread
//   Step 3 (last email) FINAL_DAYS after step 2, offering to unsubscribe
// Any reply, bounce, unsubscribe or suppression stops the sequence.
const FOLLOWUP_DAYS = Number(process.env.LEAD_AUTO_EMAIL_FOLLOWUP_DAYS) || 4;
const FINAL_DAYS = Number(process.env.LEAD_AUTO_EMAIL_FINAL_DAYS) || 5;
const SIGNATURE = (sender) =>
  `${sender}\nInternational Trade & Exports, OneRoot\n+91 96067 48773 | exports@oneroot.farm | www.oneroot.farm`;
const firstName = (n) =>
  String(n || "").trim().replace(/^(mr|mrs|ms|dr)\.?\s+/i, "").split(/\s+/)[0] || "there";

function stepEmail(step, { name, company, subject, sender = "Vasanth" }) {
  const re = /^re:/i.test(subject) ? subject : `Re: ${subject}`;
  if (step === 2) {
    return {
      subject: re,
      body: `Hi ${firstName(name)},

Just following up on my note below about turmeric supply for ${company}. I know inboxes get busy, so I wanted to bring it back to the top.

If turmeric (powder or whole) is on your list for the coming season, I'd be glad to send samples and our latest residue test reports, or set up a quick 10-minute call at a time that suits you.

Thanks,

${SIGNATURE(sender)}`,
    };
  }
  return {
    subject: re,
    body: `Hi ${firstName(name)},

I haven't heard back, so I'll assume turmeric sourcing isn't a priority for ${company} right now. No problem at all.

This is my last email. If you'd rather not hear from us again, just click the unsubscribe link at the bottom of this email (or reply "unsubscribe") and we'll take you off our list.

If things change later, I'm only a reply away.

Thanks,

${SIGNATURE(sender)}`,
  };
}

/** Buyers due for step 2 or 3 (no reply / bounce / unsubscribe since). */
async function findFollowUps({ now = new Date() } = {}) {
  const sent = await EmailMessage.aggregate([
    { $match: { autoFollowUp: true, direction: "outbound", status: { $nin: ["failed", "bounced"] } } },
    { $sort: { createdAt: 1 } },
    {
      $group: {
        _id: "$importerId",
        step: { $max: { $ifNull: ["$autoStep", 1] } },
        lastAt: { $last: "$createdAt" },
        firstSubject: { $first: "$subject" },
        to: { $last: "$recipientEmail" },
      },
    },
    { $match: { step: { $lt: 3 } } },
  ]);
  if (!sent.length) return [];
  const ids = sent.map((s) => s._id);
  const [importers, inbound] = await Promise.all([
    Importer.find({ _id: { $in: ids } }),
    EmailMessage.distinct("importerId", { importerId: { $in: ids }, direction: "inbound" }),
  ]);
  const impById = new Map(importers.map((i) => [String(i._id), i]));
  const replied = new Set(inbound.map(String));
  const emails = sent.map((s) => String(s.to || "").toLowerCase());
  const suppressed = new Set(
    (await Suppression.find({ email: { $in: [...emails, ...emails.map((e) => "@" + e.split("@")[1])] } }).select("email").lean()).map(
      (x) => x.email
    )
  );
  const out = [];
  for (const s of sent) {
    const imp = impById.get(String(s._id));
    const email = String(s.to || "").toLowerCase();
    if (!imp || !email) continue;
    if (replied.has(String(s._id)) || imp.reply_detected_at || imp.bounce_detected_at || imp.unsubscribed) continue;
    if (suppressed.has(email) || suppressed.has("@" + email.split("@")[1])) continue;
    if (!isTurmericLead(null, imp)) continue; // e.g. rice/corn buyers emailed by mistake earlier
    const wait = (s.step === 1 ? FOLLOWUP_DAYS : FINAL_DAYS) * 86400000;
    const dueAt = new Date(new Date(s.lastAt).getTime() + wait);
    out.push({ importer: imp, email, nextStep: s.step + 1, dueAt, due: dueAt <= now, subject: s.firstSubject });
  }
  return out.sort((a, b) => a.dueAt - b.dueAt);
}


/**
 * Every buyer the auto-mailer has emailed, with each step's send and open
 * status and where the sequence stands (for the CRM card). Read-only.
 */
async function getSequence({ now = new Date() } = {}) {
  const msgs = await EmailMessage.find({ autoFollowUp: true, direction: "outbound" })
    .sort({ createdAt: 1 })
    .select("importerId recipientEmail autoStep status createdAt openCount firstOpenedAt lastOpenedAt isOpenAppleMpp clickCount")
    .lean();
  if (!msgs.length) return [];
  const byImp = new Map();
  for (const m of msgs) {
    const k = String(m.importerId);
    if (!byImp.has(k)) byImp.set(k, []);
    byImp.get(k).push(m);
  }
  const ids = [...byImp.keys()];
  const [importers, inbound] = await Promise.all([
    Importer.find({ _id: { $in: ids } }).select("companyName importerName contactPerson products unsubscribed reply_detected_at bounce_detected_at").lean(),
    EmailMessage.aggregate([
      { $match: { importerId: { $in: msgs.map((m) => m.importerId) }, direction: "inbound" } },
      { $group: { _id: "$importerId", at: { $min: "$createdAt" } } },
    ]),
  ]);
  const impById = new Map(importers.map((i) => [String(i._id), i]));
  const repliedAt = new Map(inbound.map((r) => [String(r._id), r.at]));
  const emails = [...new Set(msgs.map((m) => String(m.recipientEmail || "").toLowerCase()))];
  const supp = await Suppression.find({ email: { $in: [...emails, ...emails.map((e) => "@" + e.split("@")[1])] } })
    .select("email reason createdAt")
    .lean();
  const suppBy = new Map(supp.map((x) => [x.email, x]));

  const rows = [];
  for (const [id, list] of byImp) {
    const imp = impById.get(id) || {};
    const email = String(list[list.length - 1].recipientEmail || "").toLowerCase();
    const ok = list.filter((m) => !["failed", "bounced"].includes(m.status));
    const steps = list.map((m) => {
      const human = (m.openCount || 0) > 0 && !m.isOpenAppleMpp;
      return {
        step: m.autoStep || 1,
        sentAt: m.createdAt,
        failed: ["failed", "bounced"].includes(m.status),
        opened: human || (m.clickCount || 0) > 0,
        openedAt: m.firstOpenedAt || null,
        openCount: m.openCount || 0,
        appleProxyOnly: Boolean(m.isOpenAppleMpp) && !(m.clickCount > 0),
        clicked: (m.clickCount || 0) > 0,
      };
    });
    const sup = suppBy.get(email) || suppBy.get("@" + email.split("@")[1]);
    const lastStep = Math.max(1, ...ok.map((m) => m.autoStep || 1));
    const lastAt = ok.length ? ok[ok.length - 1].createdAt : null;
    let state, note = "", nextAt = null;
    if (repliedAt.has(id) || imp.reply_detected_at) { state = "replied"; nextAt = null; note = repliedAt.get(id) || imp.reply_detected_at; }
    else if (imp.unsubscribed || (sup && sup.reason === "unsubscribed")) { state = "unsubscribed"; note = sup?.createdAt || ""; }
    else if (imp.bounce_detected_at || (sup && sup.reason === "bounced") || (ok.length === 0 && list.length)) state = "bounced";
    else if (sup) state = "blocked";
    else if (!isTurmericLead(null, imp)) state = "stopped_not_turmeric";
    else if (lastStep >= 3) state = "finished";
    else {
      state = "waiting";
      nextAt = new Date(new Date(lastAt).getTime() + (lastStep === 1 ? FOLLOWUP_DAYS : FINAL_DAYS) * 86400000);
    }
    rows.push({
      importerId: id,
      company: imp.companyName || imp.importerName || "",
      contact: imp.contactPerson || "",
      email,
      steps,
      lastStep,
      state,
      stateAt: note || null,
      nextStep: state === "waiting" ? lastStep + 1 : null,
      nextAt,
      nextDue: Boolean(nextAt && nextAt <= now),
      anyOpen: steps.some((x) => x.opened),
    });
  }
  return rows.sort((a, b) => new Date(b.steps[b.steps.length - 1].sentAt) - new Date(a.steps[a.steps.length - 1].sentAt));
}

async function tick({ now = new Date() } = {}) {
  if (ticking) return { skipped: "already running" };
  ticking = true;
  try {
    const cfg = await getConfig();
    if (!cfg.enabled) return (lastResult = "off"), { skipped: "off" };
    if (Date.now() < nextAllowedAt) return { skipped: "waiting for gap" };
    const sent = await sentTodayCount(now);
    if (sent >= cfg.perDay) return (lastResult = `daily limit reached (${sent}/${cfg.perDay})`), { skipped: "daily limit" };

    // Follow-ups (steps 2 and 3) go before new intros: they're time-sensitive.
    const follow = (await findFollowUps({ now })).filter((f) => f.due);
    const fpick = follow.find((f) => R.isWithinHours(now, timezoneFor(f.importer, null, f.email), HOURS));
    if (fpick) {
      const name = fpick.importer.companyName || fpick.importer.importerName;
      try {
        const mail = stepEmail(fpick.nextStep, { name: fpick.importer.contactPerson, company: name, subject: fpick.subject });
        const doc = await sendEmailReply({ importerId: fpick.importer._id, to: fpick.email, userName: "Vasanth", ...mail });
        if (doc?._id) await EmailMessage.updateOne({ _id: doc._id }, { $set: { autoFollowUp: true, autoStep: fpick.nextStep } });
        nextAllowedAt = Date.now() + MIN_GAP_MS + Math.random() * (MAX_GAP_MS - MIN_GAP_MS);
        lastResult = `step ${fpick.nextStep} sent to ${name} <${fpick.email}>`;
        console.log(`[LeadAutoEmail] ${lastResult} (${sent + 1}/${cfg.perDay} today)`);
        return { sent: name, step: fpick.nextStep };
      } catch (e) {
        nextAllowedAt = Date.now() + MIN_GAP_MS;
        lastResult = `step ${fpick.nextStep} failed for ${name}: ${e.message}`;
        console.error(`[LeadAutoEmail] ${lastResult}`);
        return { error: e.message };
      }
    }

    const candidates = (await findCandidates({ now, linkMissing: true })).filter((c) => !c.reason);
    // First one that is in its business hours right now.
    const pick = candidates.find((c) => R.isWithinHours(now, timezoneFor(c.importer, c.lead, c.email), HOURS));
    if (!pick) {
      lastResult = candidates.length ? `${candidates.length} due, waiting for their business hours` : "nothing due";
      return { skipped: lastResult };
    }

    const name = pick.importer.companyName || pick.importer.importerName;
    try {
      const result = await sendOneClickPersonalizedEmail({
        importerId: pick.importer._id,
        userName: "Vasanth",
        toEmail: pick.email !== String(pick.importer.email || "").toLowerCase() ? pick.email : undefined,
        toName: pick.lead.contactPerson || "",
      });
      if (result?.email?._id) await EmailMessage.updateOne({ _id: result.email._id }, { $set: { autoFollowUp: true, autoStep: 1 } });
      nextAllowedAt = Date.now() + MIN_GAP_MS + Math.random() * (MAX_GAP_MS - MIN_GAP_MS);
      lastResult = `sent to ${name} <${pick.email}>`;
      console.log(`[LeadAutoEmail] ${lastResult} (${sent + 1}/${cfg.perDay} today)`);
      return { sent: name };
    } catch (e) {
      // Don't hammer a broken address: wait a full gap before the next try.
      nextAllowedAt = Date.now() + MIN_GAP_MS;
      lastResult = `failed for ${name}: ${e.message}`;
      console.error(`[LeadAutoEmail] ${lastResult}`);
      return { error: e.message };
    }
  } finally {
    ticking = false;
  }
}

async function getStatus() {
  const cfg = await getConfig();
  const rows = await findCandidates();
  return {
    ...cfg,
    sentToday: await sentTodayCount(),
    sequence: await getSequence(),
    followUpDays: FOLLOWUP_DAYS,
    finalDays: FINAL_DAYS,
    nextAllowedAt: nextAllowedAt > Date.now() ? new Date(nextAllowedAt) : null,
    lastResult,
    due: rows.map((r) => ({
      leadId: String(r.lead._id),
      company: r.lead.company || r.lead.name || "",
      contact: r.lead.contactPerson || "",
      email: r.email,
      followUpDate: r.lead.followUpDate,
      ready: !r.reason,
      reason: r.reason,
    })),
  };
}

function startLeadAutoMailer() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick().catch((e) => console.error("[LeadAutoEmail] tick failed:", e.message)), TICK_MS);
  console.log("[LeadAutoEmail] started (checks every 5 min)");
}

module.exports = { getSequence, stepEmail, findFollowUps, timezoneFor, getConfig, setConfig, getStatus, tick, findCandidates, startLeadAutoMailer };
