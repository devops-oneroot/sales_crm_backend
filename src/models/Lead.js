const mongoose = require("mongoose");
const {
  LEAD_STATUSES,
  LEGACY_STATUSES,
  DEFAULT_LEAD_STATUS,
} = require("../lib/leadStatuses");

const remarkSchema = new mongoose.Schema(
  {
    text: { type: String, required: true },
    author: { type: String, default: "" },
  },
  { timestamps: true }
);

const documentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    url: { type: String, required: true },
    publicId: { type: String },
    resourceType: { type: String, enum: ["image", "raw"], default: "image" },
    format: { type: String },
    version: { type: Number },
    bytes: { type: Number },
  },
  { timestamps: true }
);

const contactEntrySchema = new mongoose.Schema(
  {
    name: { type: String, trim: true },
    /** Every number for this person; `phone` mirrors the first one. */
    phones: [{ type: String, trim: true }],
    phone: { type: String, trim: true },
    /** Landline / telephone numbers for this person (unrestricted); `telephoneNumber` mirrors the first one. */
    telephoneNumbers: [{ type: String, trim: true }],
    telephoneNumber: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    designation: { type: String, trim: true },
    linkedIn: { type: String, trim: true },
    /** Free-text extras that don't fit the fixed fields — one line each. */
    otherDetails: [{ type: String, trim: true }],
  },
  { _id: false }
);

const exportDetailsSchema = new mongoose.Schema(
  {
    exportIndustryType: { type: String, trim: true },
    materialType: { type: String, trim: true },
    polishLevel: { type: String, trim: true },
    minCurcumin: { type: Number, min: 0 },
    moistureLevel: { type: Number, min: 0 },
    minOilContent: { type: Number, min: 0 },
    acceptGrade: { type: String, trim: true },
    preferredOrigin: { type: String, trim: true },
    quantityNeededKg: { type: Number, min: 0 },
    kgPerBag: { type: Number, min: 0 },
    maxPrice: { type: Number, min: 0 },
    paymentDays: { type: Number, min: 0 },
    deliveryState: { type: String, trim: true },
    deliveryDistrict: { type: String, trim: true },
    deliveryPincode: { type: String, trim: true },
    incoterm: { type: String, trim: true },
    portDelivery: { type: String, trim: true },
    paymentDaysAfterSailing: { type: Number, min: 0 },
  },
  { _id: false }
);

const leadSchema = new mongoose.Schema(
  {
    leadType: {
      type: String,
      enum: ["export", "domestic"],
      default: "domestic",
    },
    name: { type: String, required: true, trim: true },
    contactPerson: { type: String, trim: true },
    contactPersons: [{ type: String, trim: true }],
    contacts: [contactEntrySchema],
    designation: { type: String, trim: true },
    phone: { type: String, trim: true },
    /** Every WhatsApp number for this lead; `whatsappNumber` mirrors the first. */
    whatsappNumbers: [{ type: String, trim: true }],
    whatsappNumber: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    emails: [{ type: String, trim: true, lowercase: true }],
    company: { type: String, trim: true },
    website: { type: String, trim: true },
    linkedIn: { type: String, trim: true },
    leadSource: { type: String, trim: true },
    address: { type: String, trim: true },
    country: { type: String, trim: true },
    // Export buyers' location within their country (free text: any country)
    stateProvince: { type: String, trim: true },
    city: { type: String, trim: true },
    postalCode: { type: String, trim: true },
    industryType: {
      type: String,
      enum: [
        "extraction",
        "masala",
        "feed",
        "ethanol",
        "starch",
        "TRADING",
        "FMCG",
      ],
      trim: true,
    },
    creditRating: { type: String, trim: true },
    companyTurnover: { type: Number, min: 0 },
    sourcingRegion: { type: String, trim: true },
    products: [
      {
        name: { type: String, trim: true },
        quantity: { type: Number, min: 0, default: 0 },
        price: { type: Number, min: 0, default: 0 },
      },
    ],
    product: {
      name: { type: String, trim: true },
      quantity: { type: Number, min: 0, default: 0 },
      price: { type: Number, min: 0, default: 0 },
    },
    industry: {
      type: String,
      enum: ["export", "domestic"],
    },
    exportDetails: exportDetailsSchema,
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      immutable: true,
    },
    responsiblePerson: { type: String, required: true, trim: true },
    followUpDate: { type: Date },
    dailyActivity: { type: String, trim: true },
    dailyActivities: [{ type: String, trim: true }],
    dailyActivityNote: { type: String, trim: true },
    dailyActivitySetOn: { type: String, trim: true },
    leadStatus: { type: String, trim: true },
    status: {
      type: String,
      // Legacy values stay accepted so a row the migration has not reached
      // yet can still be saved; every read and write maps them to current.
      enum: [...LEAD_STATUSES, ...LEGACY_STATUSES],
      default: DEFAULT_LEAD_STATUS,
    },
    /** Retired: the old board's auto-parking. Kept only so old rows still load. */
    pipelineStatus: {
      type: String,
      trim: true,
      default: null,
    },
    /** The status this lead had before the pipeline was renamed — its backup. */
    legacyStatus: { type: String, trim: true },
    remarks: [remarkSchema],
    // Free-form labels shared with the linked importer (two-way sync).
    // No default: a lead that never had tags is told apart from one cleared on purpose.
    tags: { type: [{ type: String, trim: true }], default: undefined },
    documents: [documentSchema],
    outreachLog: {
      date: { type: String, trim: true },
      call: { type: Boolean, default: false },
      email: { type: Boolean, default: false },
      whatsapp: { type: Boolean, default: false },
    },
    /** Background Apollo lookup of an import person's LinkedIn (see leadLinkedInFinder). */
    linkedInLookup: {
      at: { type: Date },
      result: { type: String, trim: true }, // added | none_found | no_linkedin | already | error
      note: { type: String, trim: true },
      website: { type: String, trim: true }, // website at the time of the lookup
    },
    followUpLog: {
      date: { type: String, trim: true },
      logged: { type: Boolean, default: false },
    },
  },
  { timestamps: true }
);

// Export leads live in Importers too: mirror every create/edit automatically.
// (Required lazily to avoid a circular import with the Importer model.)
function mirrorToImporter(doc) {
  if (!doc) return;
  require("../services/leadImporterSync").queueLeadSync(doc);
  // Re-check this lead for possible duplicates (flags only, never merges).
  require("../services/duplicateService").queueScan(doc._id);
}
leadSchema.post("save", mirrorToImporter);

// New lead (manual, CSV / Excel import, auto-created for an importer): look up an
// import person's LinkedIn on Apollo shortly after.
leadSchema.pre("save", function markNew() {
  this.$locals.wasNew = this.isNew;
});
leadSchema.post("save", function lookUpLinkedIn(doc) {
  if (doc?.$locals?.wasNew) require("../services/leadLinkedInFinder").nudge();
});
leadSchema.post("findOneAndUpdate", mirrorToImporter);

module.exports = mongoose.model("Lead", leadSchema);
