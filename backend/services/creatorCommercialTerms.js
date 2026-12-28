"use strict";

const MAX_CENTS = 999999999999n;
const DELIVERABLES = new Set(["videos", "photos", "stories"]);

class CommercialTermsError extends Error {
  constructor(message) {
    super(message);
    this.name = "CommercialTermsError";
  }
}

function cents(value, label, { required = false } = {}) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new CommercialTermsError(`${label} is required`);
    return 0n;
  }
  const raw = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof raw !== "string" || !/^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/.test(raw)) {
    throw new CommercialTermsError(`${label} must be a non-negative amount with at most two decimal places`);
  }
  const [whole, fraction = ""] = raw.split(".");
  const result = BigInt(whole) * 100n + BigInt((fraction + "00").slice(0, 2));
  if (result > MAX_CENTS) throw new CommercialTermsError(`${label} is too large`);
  return result;
}

function quantity(value, label) {
  if (value === undefined || value === null || value === "") return 0;
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== "string" || !/^(?:0|[1-9]\d{0,4})$/.test(raw)) {
    throw new CommercialTermsError(`${label} must be a whole number from 0 to 99999`);
  }
  return Number(raw);
}

function money(centsValue) {
  return `${centsValue / 100n}.${String(centsValue % 100n).padStart(2, "0")}`;
}

function normalizeCommercialTerms(value, { allowIncomplete = false } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CommercialTermsError("Commercial terms must be an object");
  }
  const input = value;
  const collaborationType = input.collaboration_type == null || input.collaboration_type === ""
    ? null : String(input.collaboration_type).toUpperCase();
  if (collaborationType !== null && !["COLLAB", "NON_COLLAB"].includes(collaborationType)) {
    throw new CommercialTermsError("Collaboration type must be COLLAB or NON_COLLAB");
  }
  const deliverableInput = input.deliverables || {};
  if (typeof deliverableInput !== "object" || Array.isArray(deliverableInput)) {
    throw new CommercialTermsError("Deliverables must be an object");
  }
  const deliverables = {
    videos: quantity(deliverableInput.videos, "Videos"),
    photos: quantity(deliverableInput.photos, "Photos"),
    stories: quantity(deliverableInput.stories, "Stories")
  };
  const deliverableNotes = input.deliverable_notes == null ? "" : String(input.deliverable_notes).trim();
  if (deliverableNotes.length > 1000) throw new CommercialTermsError("Deliverable notes must be 1000 characters or fewer");
  const adRightsInput = input.ad_rights || {};
  if (typeof adRightsInput !== "object" || Array.isArray(adRightsInput)) {
    throw new CommercialTermsError("AD Rights must be an object");
  }
  const adMode = String(adRightsInput.pricing_mode || "BUNDLED").toUpperCase();
  if (!["BUNDLED", "MONTHLY", "FIXED_TOTAL"].includes(adMode)) {
    throw new CommercialTermsError("AD Rights pricing must be BUNDLED, MONTHLY, or FIXED_TOTAL");
  }
  const months = quantity(adRightsInput.months, "AD Rights duration");
  const coverageInput = adRightsInput.coverage || { type: "ALL" };
  const coverageType = String(coverageInput.type || "ALL").toUpperCase();
  if (!["ALL", "SELECTED"].includes(coverageType)) throw new CommercialTermsError("AD Rights coverage must be ALL or SELECTED");
  const coverageKeys = coverageInput.deliverables ?? [];
  if (!Array.isArray(coverageKeys) || coverageKeys.some(key => !DELIVERABLES.has(key)) || new Set(coverageKeys).size !== coverageKeys.length) {
    throw new CommercialTermsError("AD Rights coverage contains an invalid deliverable");
  }
  if (coverageType === "SELECTED" && coverageKeys.length === 0 && months > 0) {
    throw new CommercialTermsError("Select at least one deliverable for AD Rights coverage");
  }
  if (adMode !== "BUNDLED" && months === 0 && !allowIncomplete) {
    throw new CommercialTermsError("AD Rights duration is required for separately priced rights");
  }
  if (adMode === "MONTHLY" && (adRightsInput.monthly_rate == null || adRightsInput.monthly_rate === "") && !allowIncomplete) {
    throw new CommercialTermsError("AD Rights monthly rate is required");
  }
  if (adMode === "FIXED_TOTAL" && (adRightsInput.fixed_total == null || adRightsInput.fixed_total === "") && !allowIncomplete) {
    throw new CommercialTermsError("AD Rights fixed total is required");
  }
  const pricingInput = input.pricing || {};
  if (typeof pricingInput !== "object" || Array.isArray(pricingInput)) throw new CommercialTermsError("Pricing must be an object");
  const pricingMode = String(pricingInput.mode || "PACKAGE").toUpperCase();
  if (!["PACKAGE", "ITEMIZED", "MIXED"].includes(pricingMode)) throw new CommercialTermsError("Pricing mode must be PACKAGE, ITEMIZED, or MIXED");
  const packageCents = cents(pricingInput.package_amount, "Package amount", { required: pricingMode === "PACKAGE" || pricingMode === "MIXED" });
  const lineInput = pricingInput.lines ?? [];
  if (!Array.isArray(lineInput)) throw new CommercialTermsError("Pricing lines must be a list");
  const seen = new Set();
  let lineTotal = 0n;
  const lines = lineInput.map((line, index) => {
    if (!line || typeof line !== "object" || Array.isArray(line)) throw new CommercialTermsError(`Pricing line ${index + 1} must be an object`);
    const key = String(line.key || "").toLowerCase();
    if (!DELIVERABLES.has(key) || seen.has(key)) throw new CommercialTermsError(`Pricing line ${index + 1} has an invalid or duplicate deliverable`);
    seen.add(key);
    const charging = String(line.charging || "PER_UNIT").toUpperCase();
    if (!["PER_UNIT", "FIXED", "INCLUDED"].includes(charging)) throw new CommercialTermsError(`Pricing line ${index + 1} has an invalid charging method`);
    const qty = deliverables[key];
    const unitCents = cents(line.unit_amount, `Pricing line ${index + 1} unit amount`);
    const fixedCents = cents(line.total_amount, `Pricing line ${index + 1} total amount`);
    let totalCents = 0n;
    if (charging === "PER_UNIT") {
      if (qty > 0 && (line.unit_amount == null || line.unit_amount === "") && !allowIncomplete) throw new CommercialTermsError(`Pricing line ${index + 1} unit amount is required`);
      totalCents = BigInt(qty) * unitCents;
    } else if (charging === "FIXED") {
      if ((line.total_amount == null || line.total_amount === "") && !allowIncomplete) throw new CommercialTermsError(`Pricing line ${index + 1} total amount is required`);
      totalCents = fixedCents;
    }
    lineTotal += totalCents;
    return { key, charging, unit_amount: line.unit_amount == null ? null : money(unitCents), total_amount: money(totalCents) };
  });
  if (pricingMode === "ITEMIZED" && lines.length === 0 && !allowIncomplete) throw new CommercialTermsError("Itemized pricing needs at least one pricing line");
  if (pricingMode === "PACKAGE" && lines.length) throw new CommercialTermsError("Package pricing cannot contain separately charged pricing lines");
  const contentCents = pricingMode === "PACKAGE" ? packageCents
    : pricingMode === "ITEMIZED" ? lineTotal : packageCents + lineTotal;
  const rightsChargeCents = adMode === "BUNDLED" ? 0n
    : adMode === "MONTHLY" ? cents(adRightsInput.monthly_rate, "AD Rights monthly rate") * BigInt(months)
      : cents(adRightsInput.fixed_total, "AD Rights fixed total");
  const totalCents = contentCents + rightsChargeCents;
  if (!allowIncomplete && totalCents <= 0n) throw new CommercialTermsError("Quotation total must be greater than zero");
  return {
    schema_version: 2,
    collaboration_type: collaborationType,
    raw_photos: input.raw_photos === true,
    raw_videos: input.raw_videos === true,
    deliverables,
    deliverable_notes: deliverableNotes,
    ad_rights: {
      months,
      pricing_mode: adMode,
      coverage: { type: coverageType, deliverables: coverageType === "ALL" ? [] : [...coverageKeys].sort() },
      monthly_rate: adMode === "MONTHLY" ? money(cents(adRightsInput.monthly_rate, "AD Rights monthly rate")) : null,
      fixed_total: adMode === "FIXED_TOTAL" ? money(cents(adRightsInput.fixed_total, "AD Rights fixed total")) : null
    },
    pricing: {
      mode: pricingMode,
      package_amount: pricingMode === "ITEMIZED" ? null : money(packageCents),
      lines,
      content_total: money(contentCents)
    },
    total_amount: money(totalCents)
  };
}

module.exports = { CommercialTermsError, normalizeCommercialTerms };
