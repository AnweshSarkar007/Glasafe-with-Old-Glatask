"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeCommercialTerms } = require("../services/creatorCommercialTerms");

test("package terms include independent scope flags and keep bundled AD Rights at zero add-on", () => {
  const terms = normalizeCommercialTerms({
    collaboration_type: "collab", raw_photos: true,
    deliverables: { videos: 2, photos: 5, stories: 3 },
    ad_rights: { months: 3, pricing_mode: "BUNDLED", coverage: { type: "ALL" } },
    pricing: { mode: "PACKAGE", package_amount: "25000" }
  });
  assert.equal(terms.pricing.content_total, "25000.00");
  assert.equal(terms.total_amount, "25000.00");
  assert.equal(terms.raw_photos, true);
  assert.equal(terms.raw_videos, false);
  assert.equal(terms.ad_rights.coverage.type, "ALL");
});

test("itemized pricing multiplies exact unit prices by deliverable quantities", () => {
  const terms = normalizeCommercialTerms({
    deliverables: { videos: 2, photos: 5, stories: 3 },
    ad_rights: { months: 0, pricing_mode: "BUNDLED" },
    pricing: { mode: "ITEMIZED", lines: [
      { key: "videos", charging: "PER_UNIT", unit_amount: "7000" },
      { key: "photos", charging: "PER_UNIT", unit_amount: "500" },
      { key: "stories", charging: "FIXED", total_amount: "3000" }
    ] }
  });
  assert.equal(terms.pricing.content_total, "19500.00");
  assert.equal(terms.total_amount, "19500.00");
});

test("mixed content and monthly AD Rights add each commercial component exactly once", () => {
  const terms = normalizeCommercialTerms({
    deliverables: { videos: 2, photos: 5 },
    ad_rights: { months: 3, pricing_mode: "MONTHLY", monthly_rate: "2000", coverage: { type: "SELECTED", deliverables: ["videos"] } },
    pricing: { mode: "MIXED", package_amount: "20000", lines: [
      { key: "photos", charging: "PER_UNIT", unit_amount: "100" }
    ] }
  });
  assert.equal(terms.pricing.content_total, "20500.00");
  assert.equal(terms.total_amount, "26500.00");
  assert.deepEqual(terms.ad_rights.coverage.deliverables, ["videos"]);
});

test("fixed-total AD Rights and zero-month bundled terms normalize safely", () => {
  const fixed = normalizeCommercialTerms({
    deliverables: { stories: 2 },
    ad_rights: { months: 3, pricing_mode: "FIXED_TOTAL", fixed_total: "0" },
    pricing: { mode: "PACKAGE", package_amount: "125.50" }
  });
  const bundled = normalizeCommercialTerms({
    deliverables: {}, ad_rights: { months: 0, pricing_mode: "BUNDLED" },
    pricing: { mode: "PACKAGE", package_amount: "1" }
  });
  assert.equal(fixed.total_amount, "125.50");
  assert.equal(fixed.ad_rights.fixed_total, "0.00");
  assert.equal(bundled.ad_rights.months, 0);
});

test("deliverable notes are retained and unpriced selected items cannot be submitted", () => {
  const terms = normalizeCommercialTerms({
    deliverable_notes: "Edited photos supplied without watermark",
    deliverables: { photos: 2 }, ad_rights: { months: 0, pricing_mode: "BUNDLED" },
    pricing: { mode: "PACKAGE", package_amount: "1000" }
  });
  assert.equal(terms.deliverable_notes, "Edited photos supplied without watermark");
  assert.throws(() => normalizeCommercialTerms({
    deliverables: { photos: 2 }, ad_rights: { months: 0, pricing_mode: "BUNDLED" },
    pricing: { mode: "ITEMIZED", lines: [{ key: "photos", charging: "PER_UNIT", unit_amount: "" }] }
  }), /unit amount is required/);
  assert.throws(() => normalizeCommercialTerms({
    deliverables: {}, ad_rights: { months: 2, pricing_mode: "MONTHLY", monthly_rate: "" },
    pricing: { mode: "PACKAGE", package_amount: "1000" }
  }), /monthly rate is required/);
});

test("invalid, duplicate, and over-precision pricing is rejected", () => {
  assert.throws(() => normalizeCommercialTerms({
    deliverables: { videos: 1 }, ad_rights: { months: 0 },
    pricing: { mode: "ITEMIZED", lines: [
      { key: "videos", charging: "PER_UNIT", unit_amount: "10" },
      { key: "videos", charging: "PER_UNIT", unit_amount: "10" }
    ] }
  }), /duplicate deliverable/);
  assert.throws(() => normalizeCommercialTerms({
    deliverables: {}, ad_rights: { months: 0 },
    pricing: { mode: "PACKAGE", package_amount: "10.001" }
  }), /at most two decimal places/);
  assert.throws(() => normalizeCommercialTerms({
    deliverables: { videos: 1 }, ad_rights: { months: 1, pricing_mode: "MONTHLY", monthly_rate: "2", coverage: { type: "SELECTED", deliverables: [] } },
    pricing: { mode: "PACKAGE", package_amount: "1" }
  }), /Select at least one deliverable/);
});
