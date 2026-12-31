// Creator persistence boundaries. All operations run through the authenticated
// Express service role; browser clients never receive Supabase credentials.
const MAX_BIGINT = 9223372036854775807n;
const { randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { normalizeCommercialTerms } = require("./creatorCommercialTerms");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CREATOR_TEAMS = new Set(["SOCIAL", "MARKETING"]);
const APPROACH_CHANNELS = new Map([["whatsapp", "Whatsapp"], ["call", "Call"], ["email", "Email"], ["instagram", "Instagram"]]);
const CREATOR_PROFILE_COLUMNS = "id, name, instagram_profile_url, instagram_username, contact_number, email, location, content_categories, content_language, assigned_team_member_id, found_by_employee_id, recorded_by_employee_id, followers_count, previously_worked, ads_running_currently, creator_team, relationship_status, merged_into_creator_profile_id, archived_at, archived_by, archive_reason, created_at, updated_at";
const creatorWorkDirectorySnapshots = new Map();
const CREATOR_WORK_DIRECTORY_SNAPSHOT_TTL_MS = 120_000;
const CREATOR_WORK_DIRECTORY_SNAPSHOT_LIMIT = 48;

class CreatorError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.status = status;
    if (code) this.code = code;
  }
}

function objectInput(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CreatorError(`${name} must be an object`);
  }
  return value;
}

function text(value, name, max, required = false) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new CreatorError(`${name} is required`);
    return null;
  }
  if (typeof value !== "string") throw new CreatorError(`${name} must be text`);
  const clean = value.trim();
  if (!clean && required) throw new CreatorError(`${name} is required`);
  if (clean.length > max) throw new CreatorError(`${name} is too long`);
  return clean || null;
}

function creatorLocation(value) {
  return typeof value === "string" ? value.trim().toUpperCase() || null : null;
}

function exactInteger(value, name) {
  if (value === undefined || value === null || value === "") return null;
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof raw !== "string" || !/^(0|[1-9]\d{0,18})$/.test(raw) || BigInt(raw) > MAX_BIGINT) {
    throw new CreatorError(`${name} must be a non-negative whole number within range`);
  }
  return raw;
}

function exactDecimal(value, name, maxWholeDigits, maxValue) {
  if (value === undefined || value === null || value === "") return null;
  const raw = typeof value === "number" && Number.isFinite(value) ? String(value) : value;
  if (typeof raw !== "string" || !new RegExp(`^(?:0|[1-9]\\d{0,${maxWholeDigits - 1}})(?:\\.\\d{1,2})?$`).test(raw) || (maxValue !== null && Number(raw) > maxValue)) {
    throw new CreatorError(`${name} must be a non-negative amount with at most two decimal places`);
  }
  return raw;
}

function runningAds(value, required = false) {
  const count = exactInteger(value, "Ads running currently");
  if (count === null) {
    if (required) throw new CreatorError("Ads running currently is required");
    return "0";
  }
  if (BigInt(count) > 2147483647n) throw new CreatorError("Ads running currently is too large");
  return count;
}

function creatorTeam(value, required = false) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new CreatorError("Creator team is required");
    return null;
  }
  let normalized = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (normalized === "PERFORMANCE") normalized = "MARKETING";
  if (!CREATOR_TEAMS.has(normalized)) {
    throw new CreatorError("Creator team must be social or performance");
  }
  return normalized;
}

function optionalTime(value, name) {
  const raw = text(value, name, 40);
  if (!raw) return null;
  const parts = raw.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/);
  if (!parts) {
    throw new CreatorError(`${name} must include a timezone`);
  }
  const [year, month, day, hour, minute, second] = parts.slice(1).map(Number);
  const wall = new Date(Date.UTC(year, month - 1, day, hour, minute, second || 0));
  if (year < 1000 || wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month - 1 ||
      wall.getUTCDate() !== day || wall.getUTCHours() !== hour || wall.getUTCMinutes() !== minute ||
      wall.getUTCSeconds() !== (second || 0)) throw new CreatorError(`${name} is not a valid date`);
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) throw new CreatorError(`${name} is not a valid date`);
  return date.toISOString();
}

function normalizeInstagramUsername(value) {
  const raw = text(value, "Instagram username", 300, true);
  if (!raw) return null;
  let username = raw;
  if (/^https:\/\//i.test(raw)) {
    let parsed;
    try { parsed = new URL(raw); } catch { throw new CreatorError("Invalid Instagram profile URL"); }
    if (parsed.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(parsed.hostname.toLowerCase())) {
      throw new CreatorError("Instagram profile URL must be an HTTPS instagram.com link");
    }
    const path = parsed.pathname.split("/").filter(Boolean);
    if (path.length !== 1) throw new CreatorError("Instagram profile URL must point to one creator profile");
    username = path[0];
  } else {
    username = raw.replace(/^@/, "");
  }
  username = username.toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(username)) throw new CreatorError("Invalid Instagram username");
  return username;
}

function normalizeProfile(value, options = {}) {
  const input = objectInput(value, "Profile");
  const name = text(input.name, "Creator name", 120, options.allowBlankName !== true);
  const username = normalizeInstagramUsername(input.instagram_username);
  const url = text(input.instagram_profile_url, "Instagram profile URL", 300);
  if (url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new CreatorError("Invalid Instagram profile URL"); }
    if (parsed.protocol !== "https:" || !["instagram.com", "www.instagram.com"].includes(parsed.hostname)) {
      throw new CreatorError("Instagram profile URL must be an HTTPS instagram.com link");
    }
  }
  const email = text(input.email, "Email", 254);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CreatorError("Invalid email");
  if (!Array.isArray(input.content_categories ?? [])) throw new CreatorError("Content categories must be a list");
  const categories = (input.content_categories || []).map(item => text(item, "Content category", 80, true));
  if (categories.length > 20) throw new CreatorError("Too many content categories");
  if (typeof input.previously_worked !== "boolean") throw new CreatorError("Previously worked must be Yes or No");
  const assigned = text(input.assigned_team_member_id, "Assigned team member", 36);
  if (assigned && !UUID.test(assigned)) throw new CreatorError("Invalid assigned team member");
  const followers = exactInteger(input.followers_count, "Followers count");
  if (followers === null) throw new CreatorError("Followers count is required");
  const relationshipStatus = input.relationship_status ?? "previously_worked";
  if (!["not_worked_yet", "currently_working", "previously_worked"].includes(relationshipStatus)) throw new CreatorError("Invalid creator relationship status");
  const profile = {
    name, instagram_username: username, instagram_profile_url: url,
    contact_number: text(input.contact_number, "Contact number", 40), email,
    location: creatorLocation(text(input.location, "Location", 120)), content_categories: categories,
    content_language: text(input.content_language, "Content language", 120),
    previously_worked: input.previously_worked, relationship_status: relationshipStatus, assigned_team_member_id: assigned,
    followers_count: followers
  };
  if (Object.hasOwn(input, "creator_team")) profile.creator_team = creatorTeam(input.creator_team, true);
  if (Object.hasOwn(input, "total_amount_spent") || Object.hasOwn(input, "ads_running_currently")) {
    const amount = exactDecimal(input.total_amount_spent, "Total amount spent", 10, null);
    if (amount === null) throw new CreatorError("Total amount spent is required");
    profile.total_amount_spent = amount;
    profile.ads_running_currently = runningAds(input.ads_running_currently, true);
  }
  return profile;
}

function dateOnly(value, name, required = false) {
  const raw = text(value, name, 10, required);
  if (!raw) return null;
  const parts = raw.match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (!parts) throw new CreatorError(`${name} must be a valid date`);
  const [year, month, day] = parts.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new CreatorError(`${name} must be a valid date`);
  }
  return raw;
}

function currentIstDateOnly() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date()).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function httpUrl(value, name, required = true) {
  const raw = text(value, name, 1000, required);
  if (!raw) return null;
  let parsed;
  try { parsed = new URL(raw); } catch { throw new CreatorError(`${name} must be a valid URL`); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new CreatorError(`${name} must use HTTP or HTTPS`);
  return raw;
}

function limitedWords(value, name, maxWords, maxCharacters, required = true) {
  const clean = text(value, name, maxCharacters, required);
  if (!clean) return null;
  if (clean.split(/\s+/).filter(Boolean).length > maxWords) {
    throw new CreatorError(`${name} must be ${maxWords} words or fewer`);
  }
  return clean;
}

function approachChannel(value, { required = true } = {}) {
  const requested = (Array.isArray(value) ? value : String(value || "").split(","))
    .filter(item => String(item || "").trim());
  if (!requested.length && required) throw new CreatorError("Select at least one Approach channel");
  return [...new Set(requested.map(item => {
    const normalized = text(item, "Approached via", 20, true)?.toLowerCase();
    const channel = APPROACH_CHANNELS.get(normalized);
    if (!channel) throw new CreatorError("Approached via must be Whatsapp, Call, Email, or Instagram");
    return channel;
  }))];
}

function quoteMoney(value, name) {
  const amount = exactDecimal(value, name, 10, 9999999999.99);
  return amount;
}

function moneyCents(value, name) {
  const amount = exactDecimal(value, name, 10, 9999999999.99);
  if (amount === null) return null;
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
}

function formatMoneyString(cents) {
  const whole = cents / 100n;
  const fraction = String(cents % 100n).padStart(2, "0");
  return fraction === "00" ? String(whole) : `${whole}.${fraction.replace(/0$/, "")}`;
}

function fixedMoneyFromCents(cents) {
  return `${cents / 100n}.${String(cents % 100n).padStart(2, "0")}`;
}

function historicalPaidWorkAmount(work, workData = work?.work_data) {
  const historicalImport = work?.is_historical === true || workData?.historical_import === true
    || String(workData?.historical_import || "").toLowerCase() === "true";
  const paymentStatus = String(workData?.payment_status || "").trim().toLowerCase();
  const isPaid = work?.creator_settlement_status === "fully_paid" || work?.work_status === "payment_complete" || paymentStatus === "paid";
  if (!historicalImport || !isPaid) return null;
  const amount = [workData?.total_paid_amount, workData?.final_amount]
    .find(value => value !== null && value !== undefined && String(value).trim() !== "");
  if (amount === undefined) return null;
  try {
    const cents = moneyCents(String(amount), "Historical paid amount");
    return cents === null ? null : fixedMoneyFromCents(cents);
  } catch { return null; }
}

function sumMoneyRows(rows, field) {
  return fixedMoneyFromCents(rows.reduce((sum, row) => sum + (moneyCents(String(row[field] ?? "0"), field) || 0n), 0n));
}

function normalizeApproachQuote(value, { allowIncomplete = false } = {}) {
  const input = allowIncomplete && (value === undefined || value === null)
    ? { videos: [], ad_rights: [] } : objectInput(value, "First quote");
  const videoRows = input.videos ?? (allowIncomplete ? [] : null);
  const adRightsRows = input.ad_rights ?? (allowIncomplete ? [] : null);
  if (!Array.isArray(videoRows) || (!allowIncomplete && videoRows.length < 1) || videoRows.length > 50) {
    throw new CreatorError("Creator quotation must contain between 1 and 50 Content rows");
  }
  if (!Array.isArray(adRightsRows) || adRightsRows.length > 50) {
    throw new CreatorError("Ad Rights records must be a list of 50 records or fewer");
  }
  let videoTotalCents = 0n;
  let adRightsTotalCents = 0n;
  const videos = videoRows.map((value, index) => {
    const row = objectInput(value, `Video ${index + 1}`);
    const videoCost = quoteMoney(row.video_cost, `Video ${index + 1} cost`);
    if (!allowIncomplete && index === 0 && videoCost === null) throw new CreatorError("Content 1 price is required");
    const months = exactInteger(row.ad_rights_months, `Video ${index + 1} Ad Rights months`);
    const amount = quoteMoney(row.ad_rights_amount, `Video ${index + 1} Ad Rights amount`);
    if ((months === null) !== (amount === null)) throw new CreatorError(`Video ${index + 1} Ad Rights months and amount must be entered together`);
    if (months !== null && BigInt(months) < 1n) throw new CreatorError(`Video ${index + 1} Ad Rights months must be positive`);
    videoTotalCents += moneyCents(videoCost, `Video ${index + 1} cost`) || 0n;
    if (months !== null && amount !== null) adRightsTotalCents += (moneyCents(amount, `Video ${index + 1} Ad Rights amount`) || 0n) * BigInt(months);
    return {
      video_number: index + 1,
      video_cost: videoCost,
      ad_rights_months: months,
      ad_rights_amount: amount
    };
  });
  const adRights = adRightsRows.map((value, index) => {
    const row = objectInput(value, `Ad Rights ${index + 1}`);
    const months = exactInteger(row.months, `Ad Rights ${index + 1} months`);
    const amount = quoteMoney(row.amount, `Ad Rights ${index + 1} amount`);
    if ((months === null) !== (amount === null)) throw new CreatorError(`Ad Rights ${index + 1} months and amount must be entered together`);
    if (months !== null && BigInt(months) < 1n) throw new CreatorError(`Ad Rights ${index + 1} months must be positive`);
    if (months !== null && amount !== null) adRightsTotalCents += (moneyCents(amount, `Ad Rights ${index + 1} amount`) || 0n) * BigInt(months);
    return { months, amount };
  });
  const maxQuoteCents = 999999999999n;
  if (videoTotalCents > maxQuoteCents || adRightsTotalCents > maxQuoteCents || videoTotalCents + adRightsTotalCents > maxQuoteCents) {
    throw new CreatorError("Quote total is too large");
  }
  return {
    first_quote: { videos, ad_rights: adRights },
    video_total: formatMoneyString(videoTotalCents),
    ad_rights_total: formatMoneyString(adRightsTotalCents),
    quotation: formatMoneyString(videoTotalCents + adRightsTotalCents)
  };
}

function normalizeApproach(value, { allowIncomplete = false } = {}) {
  const input = objectInput(value, "Approach");
  const conceptIdea = limitedWords(input.concept_idea, "Concept of Idea", 100, 1000, false);
  const conceptLink = httpUrl(input.concept_link, "Concept Link", false);
  const scriptLink = httpUrl(input.script_link, "Script Link", false);
  const channels = approachChannel(input.approached_via, { required: !allowIncomplete });
  const approach = {
    approach_concept_idea: conceptIdea,
    approach_concept_link: conceptLink,
    approach_script_link: scriptLink,
    approach_remarks: text(input.remarks, "Remarks", 5000),
    approach_date: dateOnly(input.approach_date, "Approach date", !allowIncomplete),
    approach_channels: channels,
    approached_via: channels[0],
    ...normalizeApproachQuote(input.quote, { allowIncomplete })
  };
  return approach;
}

function normalizeApproachCommunicationFiles(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > 50) {
    throw new CreatorError("Upload up to 50 communication files");
  }
  return value.map((file, index) => {
    const input = objectInput(file, `Communication file ${index + 1}`);
    const id = text(input.id, `Communication file ${index + 1} id`, 80, true);
    const path = text(input.path, `Communication file ${index + 1} path`, 1000, true);
    const storageBucket = text(input.storage_bucket, `Communication file ${index + 1} bucket`, 120);
    const fileName = text(input.file_name, `Communication file ${index + 1} name`, 255, true);
    const contentType = text(input.content_type, `Communication file ${index + 1} type`, 160) || "application/octet-stream";
    const size = exactInteger(input.size, `Communication file ${index + 1} size`);
    return { id, path, storage_bucket: storageBucket || null, file_name: fileName, content_type: contentType, size };
  });
}

function creatorId(value) {
  if (typeof value !== "string" || !UUID.test(value)) throw new CreatorError("Invalid creator ID");
  return value;
}

function timestampEpochMicros(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return null;
  const wholeSecond = Date.parse(`${match[1]}T${match[2]}${match[4]}`);
  if (!Number.isFinite(wholeSecond)) return null;
  const micros = (match[3] || "").padEnd(6, "0").slice(0, 6);
  return BigInt(wholeSecond) * 1000n + BigInt(micros || "0");
}

function pageOptions(input) {
  const offset = input.offset === undefined ? 0 : Number(input.offset);
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new CreatorError("Invalid page size or offset");
  }
  return { offset, limit };
}

function creatorWorkStatus(work) {
  const storedStatus = String(work?.work_status || "");
  if (storedStatus === "cancelled") return storedStatus;
  if (storedStatus === "rejected") return storedStatus;
  if (work?.creator_settlement_status === "fully_paid") return "payment_complete";
  return storedStatus || "not_started";
}

function creatorWorkIsClosed(work) {
  const status = String(work?.work_status || "");
  return ["cancelled", "rejected", "payment_complete"].includes(status)
    || work?.creator_settlement_status === "fully_paid";
}

function creatorWorkIsActiveForRelationship(work) {
  return !work?.is_historical && !work?.archived_at && !creatorWorkIsClosed(work);
}

function creatorRelationshipStatus(profile, works) {
  if (works.some(creatorWorkIsActiveForRelationship)) return "currently_working";
  const hasPriorWork = Boolean(profile?.previously_worked) || works.some(work =>
    !["cancelled", "rejected"].includes(work.work_status)
  );
  return hasPriorWork ? "previously_worked" : "not_worked_yet";
}

function creatorWorkTeam(work, legacy = work?.work_data || {}) {
  const value = String(work?.creator_team || legacy?.creator_team || "").trim().toUpperCase();
  if (value === "MARKETING") return "PERFORMANCE";
  return ["SOCIAL", "PERFORMANCE"].includes(value) ? value : null;
}

function checkDb(result, context) {
  if (!result.error) return result;
  const error = result.error;
  if (context === "creatorRightsInvoice" && ["23514", "22023", "40001"].includes(error.code)) {
    throw new CreatorError(error.message || "Approved AD Rights invoice sets are immutable", 409);
  }
  if (error.code === "P0002") throw new CreatorError("Creator not found", 404);
  if (error.code === "23505") {
    if (context === "createProfile") throw new CreatorError("This creator profile already exists. Open it from Creator Dashboard or create work for that creator.", 409);
    if (context === "create") throw new CreatorError("This Instagram username already exists. Apply allow_repeat_influencer_campaigns.sql.tmp in Supabase to save a new campaign for this creator.", 409);
    throw new CreatorError("This Instagram username already exists", 409);
  }
  if (error.code === "23503") throw new CreatorError(context === "followup" ? "Creator not found" : "Assigned team member not found", context === "followup" ? 404 : 400);
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code)) {
    if (context === "creatorAccounts") {
      throw new CreatorError("Creator Instagram identity history is not ready.", 503);
    }
    if (context === "creatorExecution") {
      throw new CreatorError("Work-scoped Execution is not ready. Apply backend/sql/creator_v2/010_creator_execution_dispatch.sql before using it.", 503);
    }
    if (context === "metrics") {
      throw new CreatorError("Creator metrics storage is not ready. Apply the creator metrics Supabase SQL before saving.", 503);
    }
    if (context === "quotation") {
      throw new CreatorError("Quotation decisions are not ready. Apply the quotation-status Supabase SQL before saving.", 503);
    }
    if (context === "founderPrice") {
      throw new CreatorError("Founder price storage is not ready. Apply the founder-price Supabase SQL before saving.", 503);
    }
    if (context === "negotiation") {
      throw new CreatorError("Negotiation history storage is not ready. Apply the creator negotiation Supabase SQL before saving.", 503);
    }
    if (context === "approach") {
      throw new CreatorError("Approach storage is not ready. Apply the Approach Supabase SQL before saving.", 503);
    }
    if (context === "creatorApproach") {
      throw new CreatorError("Work-scoped Approach storage is not ready. Apply creator_v2/009_creator_work_approach.sql after its dependencies.", 503);
    }
    if (context === "workflowNegotiation") {
      throw new CreatorError("Creator workflow Negotiation storage is not ready. Apply the Negotiation columns Supabase SQL before saving.", 503);
    }
    if (["createProfile", "updateProfile", "listProfiles", "createWork", "listWorks", "workAssignment"].includes(context)) {
      throw new CreatorError("Creator workspace schema is incomplete. Confirm creator_profiles_and_works.sql, creator_founder_decision_workflow.sql, and creator_work_assignment_history.sql are applied in Supabase.", 503);
    }
    throw new CreatorError("Creator storage is not ready. Apply the two-table Supabase SQL before saving.", 503);
  }
  if (context === "workAssignment" && error.code === "23514" && /active team member/i.test(error.message || "")) throw new CreatorError("Select an active team member");
  if (["23502", "23514", "22P02", "22003"].includes(error.code)) throw new CreatorError("Invalid creator details");
  console.error("[creators] Database operation failed", {
    code: error.code || "unknown",
    context,
    message: String(error.message || "").slice(0, 500),
    details: String(error.details || "").slice(0, 500),
    hint: String(error.hint || "").slice(0, 300)
  });
  const diagnosticCode = String(error.code || "DB_ERROR").replace(/[^A-Z0-9_]/gi, "").slice(0, 24);
  throw new CreatorError(`Could not save or load creators. Error code ${diagnosticCode}.`, 500);
}

async function resolveCreatorDocumentStorage(_db, storageBucket, storagePath, _context) {
  if (!storageBucket || !storagePath) throw new CreatorError("Creator document storage reference is incomplete", 404);
  return { storage_bucket: storageBucket, storage_path: storagePath };
}

async function createCreatorProfile(db, body, actorId) {
  const input = objectInput(body, "Profile");
  const recorderId = actorId ? creatorId(actorId) : null;
  const finderId = text(input.found_by_employee_id, "Creator finder", 36, true);
  if (!recorderId) throw new CreatorError("Recorder identity is required", 403);
  if (!finderId || !UUID.test(finderId)) throw new CreatorError("Select who found this creator");
  const employeeRows = checkDb(await db.from("employee_users").select("id, is_active")
    .in("id", [...new Set([recorderId, finderId])]), "assignee").data || [];
  const employeesById = new Map(employeeRows.map(employee => [employee.id, employee]));
  if (!employeesById.get(recorderId)?.is_active) throw new CreatorError("An active recorder is required", 403);
  if (!employeesById.get(finderId)?.is_active) throw new CreatorError("Select an active employee who found the creator");
  const normalized = normalizeProfile({
    ...input,
    previously_worked: typeof input.previously_worked === "boolean" ? input.previously_worked : false,
    relationship_status: input.relationship_status || "not_worked_yet"
  }, { allowBlankName: true });
  const duplicate = checkDb(await db.from("creator_profiles").select("id, name, instagram_username")
    .eq("instagram_username", normalized.instagram_username)
    .is("archived_at", null).is("merged_into_creator_profile_id", null).maybeSingle(), "createProfile");
  if (duplicate.data) throw new CreatorError(`This creator already exists: ${duplicate.data.name || "Creator"} (@${duplicate.data.instagram_username}). Open the existing profile.`, 409);
  const profile = {
    name: normalized.name,
    instagram_profile_url: normalized.instagram_profile_url,
    instagram_username: normalized.instagram_username,
    contact_number: normalized.contact_number,
    email: normalized.email,
    location: normalized.location,
    content_categories: normalized.content_categories,
    content_language: normalized.content_language,
    found_by_employee_id: finderId,
    recorded_by_employee_id: recorderId,
    followers_count: normalized.followers_count,
    previously_worked: normalized.previously_worked,
    relationship_status: normalized.relationship_status,
    updated_at: new Date().toISOString()
  };
  if (Object.hasOwn(normalized, "creator_team")) profile.creator_team = normalized.creator_team;
  if (Object.hasOwn(normalized, "total_amount_spent")) {
    profile.total_amount_spent = normalized.total_amount_spent;
    profile.ads_running_currently = normalized.ads_running_currently;
  }
  const result = await db.from("creator_profiles").insert(profile).select(CREATOR_PROFILE_COLUMNS).single();
  if (result.error?.code === "23505") {
    const existing = checkDb(await db.from("creator_profiles").select("id, name, instagram_username")
      .eq("instagram_username", normalized.instagram_username).is("archived_at", null)
      .is("merged_into_creator_profile_id", null).maybeSingle(), "createProfile").data;
    if (existing) throw new CreatorError(`This creator already exists: ${existing.name || "Creator"} (@${existing.instagram_username}). Open the existing profile.`, 409);
  }
  return checkDb(result, "createProfile").data;
}

async function updateCreatorProfile(db, id, body) {
  creatorId(id);
  const profileOwner = checkDb(await db.from("creator_profiles").select("id, merged_into_creator_profile_id, archived_at")
    .eq("id", id).maybeSingle(), "updateProfile");
  if (!profileOwner.data) throw new CreatorError("Creator not found", 404);
  if (profileOwner.data.merged_into_creator_profile_id) {
    throw new CreatorError("Edit the canonical creator profile instead", 409);
  }
  if (profileOwner.data.archived_at) throw new CreatorError("Archived creator profiles cannot be edited", 409);
  const input = objectInput(body, "Profile");
  const normalized = normalizeProfile({
    ...input,
    previously_worked: typeof input.previously_worked === "boolean" ? input.previously_worked : false,
    relationship_status: input.relationship_status || "not_worked_yet"
  }, { allowBlankName: true });
  const duplicate = checkDb(await db.from("creator_profiles").select("id, name, instagram_username")
    .eq("instagram_username", normalized.instagram_username).neq("id", id)
    .is("archived_at", null).is("merged_into_creator_profile_id", null).maybeSingle(), "updateProfile");
  if (duplicate.data) throw new CreatorError(`This creator already exists: ${duplicate.data.name || "Creator"} (@${duplicate.data.instagram_username}). Open the existing profile.`, 409);
  const profile = {
    name: normalized.name,
    instagram_profile_url: normalized.instagram_profile_url,
    instagram_username: normalized.instagram_username,
    contact_number: normalized.contact_number,
    email: normalized.email,
    location: normalized.location,
    content_categories: normalized.content_categories,
    content_language: normalized.content_language,
    followers_count: normalized.followers_count,
    previously_worked: normalized.previously_worked,
    relationship_status: normalized.relationship_status,
    updated_at: new Date().toISOString()
  };
  if (Object.hasOwn(normalized, "creator_team")) profile.creator_team = normalized.creator_team;
  const result = checkDb(await db.from("creator_profiles").update(profile).eq("id", id).select("id").maybeSingle(), "updateProfile");
  if (!result.data) throw new CreatorError("Creator not found", 404);
  return { id, ...profile };
}

async function updateCreatorProfileRelationshipStatus(db, id, value) {
  creatorId(id);
  const status = text(value, "Creator relationship status", 40, true);
  if (!["not_worked_yet", "currently_working", "previously_worked"].includes(status)) {
    throw new CreatorError("Invalid creator relationship status");
  }
  const result = checkDb(await db.from("creator_profiles").update({
    relationship_status: status,
    updated_at: new Date().toISOString()
  }).eq("id", id).is("merged_into_creator_profile_id", null).is("archived_at", null)
    .select("id, relationship_status").maybeSingle(), "updateProfileRelationshipStatus");
  if (!result.data) throw new CreatorError("Active creator profile not found", 404);
  return result.data;
}

async function mergeCreatorProfiles(db, sourceId, targetId, actorId = null) {
  creatorId(sourceId);
  creatorId(targetId);
  const actor = actorId ? creatorId(actorId) : null;
  if (sourceId === targetId) throw new CreatorError("Choose two different creator profiles");
  const result = await db.rpc("merge_creator_profiles", {
    p_source_creator_profile_id: sourceId,
    p_target_creator_profile_id: targetId,
    p_merged_by: actor
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator profile not found", 404);
  if (["23514", "22023"].includes(result.error?.code)) throw new CreatorError(result.error.message || "These creator profiles cannot be merged", 409);
  return checkDb(result, "mergeCreatorProfiles").data;
}

async function listCreatorProfiles(db, query = {}) {
  const { offset, limit } = pageOptions(query);
  const assignmentOptionsOnly = /^(?:1|true)$/i.test(String(query.assignmentOptions || ""));
  const profileColumns = assignmentOptionsOnly
    ? "id, name, instagram_username, instagram_profile_url, creator_team, assigned_team_member_id, archived_at, created_at, merged_into_creator_profile_id"
    : CREATOR_PROFILE_COLUMNS;
  let profileQuery = db.from("creator_profiles").select(profileColumns, { count: "exact" })
    .is("merged_into_creator_profile_id", null);
  if (Array.isArray(query._creatorProfileIds)) {
    if (!query._creatorProfileIds.length) return { data: [], total: 0, hasMore: false };
    profileQuery = profileQuery.in("id", query._creatorProfileIds);
  }
  const search = assignmentOptionsOnly ? String(query.search || "").trim().replace(/[^\p{L}\p{N} @._-]/gu, "").slice(0, 80) : "";
  if (search) {
    const term = search.replace(/[%_*]/g, "");
    if (term) profileQuery = profileQuery.or(`name.ilike.*${term}*,instagram_username.ilike.*${term}*`);
  }
  if (!/^(?:1|true)$/i.test(String(query.includeArchived || ""))) profileQuery = profileQuery.is("archived_at", null);
  const result = checkDb(await profileQuery
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(offset, offset + limit - 1), "listProfiles");
  const profiles = result.data || [];
  const ids = profiles.map(profile => profile.id);
  const mergedProfilesResult = ids.length
    ? checkDb(await db.from("creator_profiles").select("id, merged_into_creator_profile_id")
      .in("merged_into_creator_profile_id", ids), "listProfiles")
    : { data: [] };
  const identityIds = [...new Set([...ids, ...(mergedProfilesResult.data || []).map(profile => profile.id)])];
  const canonicalById = new Map(ids.map(id => [id, id]));
  for (const profile of mergedProfilesResult.data || []) canonicalById.set(profile.id, profile.merged_into_creator_profile_id);
  if (assignmentOptionsOnly) {
    return {
      data: profiles.map(profile => ({
        id: profile.id,
        name: profile.name,
        instagram_username: profile.instagram_username,
        instagram_profile_url: profile.instagram_profile_url,
        creator_team: profile.creator_team,
        assigned_team_member_id: profile.assigned_team_member_id,
        archived_at: profile.archived_at,
      })),
      total: result.count || 0,
      hasMore: offset + profiles.length < (result.count || 0)
    };
  }
  if (query.summary === "1" || query.summary === "true") {
    const summaryWorks = identityIds.length
      ? checkDb(await db.from("creator_works").select("id, creator_profile_id, creator_team, work_number, is_historical, assigned_team_member_id, title, work_status, creator_settlement_status, accepted_offer_id, negotiation_started, founder_decision, founder_decision_type, founder_decision_by, founder_decision_at, founder_offer_price, team_response_status, team_counter_price, work_data, archived_at, created_at")
        .in("creator_profile_id", identityIds).order("created_at", { ascending: false }).order("id", { ascending: false }), "listProfiles")
      : { data: [] };
    const worksByProfile = new Map();
    for (const storedWork of summaryWorks.data || []) {
      const workData = storedWork.work_data && typeof storedWork.work_data === "object" ? storedWork.work_data : {};
      const work = { ...storedWork, work_data: workData, work_status: creatorWorkStatus(storedWork) };
      const canonicalId = canonicalById.get(work.creator_profile_id) || work.creator_profile_id;
      if (!worksByProfile.has(canonicalId)) worksByProfile.set(canonicalId, []);
      worksByProfile.get(canonicalId).push(work);
    }
    const data = profiles.filter(profile => !profile.merged_into_creator_profile_id).map(profile => {
      const works = worksByProfile.get(profile.id) || [];
      const currentWorks = works.map(work => ({ ...work, creator_team: creatorWorkTeam(work), work_status: creatorWorkStatus(work) }));
      const activeWorks = currentWorks.filter(creatorWorkIsActiveForRelationship);
      const workSummaries = currentWorks.map(work => {
        const data = work.work_data && typeof work.work_data === "object" ? work.work_data : {};
        return {
          id: work.id,
          is_historical: Boolean(work.is_historical),
          archived_at: work.archived_at,
          assigned_team_member_id: work.assigned_team_member_id,
          creator_team: work.creator_team,
          work_number: work.work_number,
          title: work.title,
          work_status: work.work_status,
          creator_settlement_status: work.creator_settlement_status,
          created_at: work.created_at,
          work_date: data.work_date || null,
          founder_decision: work.founder_decision,
          founder_decision_type: work.founder_decision_type,
          founder_offer_price: work.founder_offer_price,
          team_response_status: work.team_response_status,
          team_counter_price: work.team_counter_price,
          original_quote: data.creator_quoted_amount ?? data.quotation ?? null,
          negotiated_rate: data.final_amount ?? data.accepted_quotation_price ?? data.negotiated_rate ?? null,
          execution_date: data.execution_date || null,
          payment_recorded: work.creator_settlement_status === "fully_paid"
        };
      });
      return {
        ...profile,
        creator_teams: [...new Set(currentWorks.map(work => work.creator_team).filter(Boolean))],
        work_count: works.length,
        works: workSummaries,
        latest_work: workSummaries[0] || null,
        latest_active_work: workSummaries.find(creatorWorkIsActiveForRelationship) || null,
        has_active_work: activeWorks.length > 0,
        active_work_count: activeWorks.length,
        relationship_status: creatorRelationshipStatus(profile, currentWorks)
      };
    });
    return {
      data: await addCreatorAssigneeNames(db, data),
      total: result.count || 0,
      hasMore: offset + profiles.length < (result.count || 0)
    };
  }
  const worksResult = identityIds.length
    ? checkDb(await db.from("creator_works").select("id, creator_profile_id, creator_team, title, work_status, is_historical, creator_settlement_status, accepted_offer_id, negotiation_started, founder_decision, founder_decision_type, founder_offer_price, team_response_status, team_counter_price, work_data, archived_at, created_at, updated_at")
      .in("creator_profile_id", identityIds).order("created_at", { ascending: false }), "listProfiles")
    : { data: [] };
  const worksByProfile = new Map();
  for (const storedWork of worksResult.data || []) {
    const workData = storedWork.work_data && typeof storedWork.work_data === "object" ? storedWork.work_data : {};
    const work = { ...storedWork, work_data: workData, work_status: creatorWorkStatus(storedWork) };
    const canonicalId = canonicalById.get(work.creator_profile_id) || work.creator_profile_id;
    if (!worksByProfile.has(canonicalId)) worksByProfile.set(canonicalId, []);
    worksByProfile.get(canonicalId).push(work);
  }
  return {
    data: await addCreatorAssigneeNames(db, profiles.filter(profile => !profile.merged_into_creator_profile_id).map(profile => {
      const works = worksByProfile.get(profile.id) || [];
      const activeWorkCount = works.filter(creatorWorkIsActiveForRelationship).length;
      const hasActiveWork = activeWorkCount > 0;
      const relationshipStatus = creatorRelationshipStatus(profile, works);
      return {
        ...profile, works,
        creator_teams: [...new Set(works.map(work => creatorWorkTeam(work)).filter(Boolean))],
        latest_work: works[0] || null, has_active_work: hasActiveWork, active_work_count: activeWorkCount, relationship_status: relationshipStatus
      };
    })),
    total: result.count || 0,
    hasMore: offset + profiles.length < (result.count || 0)
  };
}

async function getCreatorProfile(db, id) {
  creatorId(id);
  let result = checkDb(await db.from("creator_profiles").select(CREATOR_PROFILE_COLUMNS).eq("id", id).maybeSingle(), "listProfiles");
  if (!result.data) throw new CreatorError("Creator not found", 404);
  const canonicalId = result.data.merged_into_creator_profile_id || result.data.id;
  if (result.data.merged_into_creator_profile_id) {
    result = checkDb(await db.from("creator_profiles").select(CREATOR_PROFILE_COLUMNS)
      .eq("id", result.data.merged_into_creator_profile_id).maybeSingle(), "listProfiles");
    if (!result.data) throw new CreatorError("Merged creator profile target not found", 409);
  }
  const archiveEvents = result.data.archived_at
    ? checkDb(await db.from("creator_profile_events").select("id, event_kind, changed_by, occurred_at, snapshot, reason")
      .eq("creator_profile_id", canonicalId).order("occurred_at", { ascending: true }), "creatorProfileHistory").data || []
    : [];
  const archiveActorIds = [...new Set(archiveEvents.map(event => event.changed_by).filter(Boolean))];
  const archiveActors = archiveActorIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", archiveActorIds), "creatorProfileHistory").data || []
    : [];
  const archiveActorNames = new Map(archiveActors.map(actor => [actor.id, actor.employee_name]));
  return (await addCreatorAssigneeNames(db, [{ ...result.data,
    archive_history: archiveEvents.map(event => ({ ...event, changed_by_name: archiveActorNames.get(event.changed_by) || "Former team member" })) }]))[0];
}



async function getCreatorIdentityProfileIds(db, profileId) {
  creatorId(profileId);
  const profile = checkDb(await db.from("creator_profiles").select("id, merged_into_creator_profile_id")
    .eq("id", profileId).maybeSingle(), "creatorAccounts").data;
  if (!profile) throw new CreatorError("Creator not found", 404);
  const canonicalId = profile.merged_into_creator_profile_id || profile.id;
  const aliases = checkDb(await db.from("creator_profiles").select("id")
    .in("merged_into_creator_profile_id", [canonicalId]), "creatorAccounts").data || [];
  return [...new Set([canonicalId, ...aliases.map(row => row.id)])];
}


async function createCreatorWork(db, profileId, body, actorId) {
  creatorId(profileId);
  const input = objectInput(body, "Work");
  const title = text(input.title, "Work title", 160, true);
  const brief = text(input.brief, "Work brief", 4000);
  // New work rows use normalized Creator tables and do not create a legacy campaign row.
  const result = checkDb(await db.rpc("create_creator_work_native", {
    p_creator_profile_id: profileId,
    p_title: title,
    p_brief: brief,
    p_created_by: actorId || null
  }), "createWork");
  return result.data;
}

async function createCreatorBrief(db, body, actorId = null) {
  const input = objectInput(body, "Work brief");
  const title = text(input.title, "Work title", 160, true);
  const brief = text(input.brief, "Work brief", 4000);
  const deadlineDate = dateOnly(input.deadline_date, "Work deadline");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Creator identity is required to record this brief", 403);
  const result = checkDb(await db.rpc("create_creator_brief_with_deadline", {
    p_title: title,
    p_brief: brief,
    p_deadline_date: deadlineDate,
    p_created_by: actor
  }), "createWorkBrief");
  return result.data;
}

async function assignCreatorToWork(db, workId, body, actorId = null) {
  creatorId(workId);
  const actor = actorId ? creatorId(actorId) : null;
  const input = objectInput(body, "Creator assignment");
  const creatorProfileId = creatorId(text(input.creator_profile_id, "Creator profile ID", 36, true));
  const team = text(input.creator_team, "Work team", 20, true)?.toUpperCase();
  if (!["SOCIAL", "PERFORMANCE"].includes(team)) throw new CreatorError("Choose Social or Performance for this work");
  const result = await db.rpc("assign_creator_to_work_native", {
    p_creator_work_id: workId,
    p_creator_profile_id: creatorProfileId,
    p_creator_team: team,
    p_assigned_by: actor
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator or work not found", 404);
  if (["23514", "22023"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Creator cannot be assigned to this work", 409);
  return checkDb(result, "assignCreatorToWork").data;
}

async function reassignCreatorWork(db, id, value, actorId) {
  creatorId(id);
  const input = objectInput(value, "Work assignment");
  const assigneeId = input.assigned_team_member_id == null || input.assigned_team_member_id === ""
    ? null : creatorId(input.assigned_team_member_id);
  const actor = actorId ? creatorId(actorId) : null;
  if (assigneeId) {
    const assignee = checkDb(await db.from("employee_users").select("id, designation")
      .eq("id", assigneeId).eq("is_active", true).maybeSingle(), "assignee");
    if (!isEligibleCreatorWorkAssignee(assignee.data)) {
      throw new CreatorError("Choose an active Social, Performance, or Influencer Marketing team member");
    }
  }
  const result = await db.rpc("reassign_creator_work", {
    p_creator_work_id: id,
    p_assigned_team_member_id: assigneeId,
    p_assigned_by: actor
  });
  if (result.error?.code === "23514" && /active team member/i.test(result.error.message || "")) throw new CreatorError("Select an active team member");
  checkDb(result, "workAssignment");
  return result.data;
}

function isEligibleCreatorWorkAssignee(employee) {
  const designation = String(employee?.designation || "").trim().toLocaleLowerCase();
  return designation === "social" || designation === "performance" || designation === "influencer marketing";
}

async function listCreatorWorks(db, profileId) {
  creatorId(profileId);
  const identityIds = await getCreatorIdentityProfileIds(db, profileId);
  const result = checkDb(await db.from("creator_works").select("*")
    .in("creator_profile_id", identityIds).order("created_at", { ascending: false }), "listWorks");
  return (result.data || []).map(work => {
    const status = creatorWorkStatus(work);
    return {
      ...work,
      work_status: status,
      rejection_reason: work.rejection_reason || null,
      rejected_at: work.rejected_at || null,
      rejection_source: work.rejection_source || null
    };
  });
}

function resolveCreatorWorkUpdateState(work, candidates, { payablesById = new Map(), rightsById = new Map(), allPayables = [], allRightsPurchases = [] } = {}) {
  const workId = work?.id;
  const active = new Set();
  const unreadByCategory = {};
  const actionIdsByCategory = {};
  const latestByCategory = {};
  for (const [category, items] of Object.entries(candidates || {})) {
    const actionable = (items || []).filter(item => {
      if (!item.request || !item.decision) return false;
      if (category === "quotation_update") {
        const latestPrice = items.reduce((best, current) => !best || Date.parse(current.request?.requested_at || current.notice.created_at || "") > Date.parse(best.request?.requested_at || best.notice.created_at || "") ? current : best, null);
        return item === latestPrice && (item.decision.action === "rejected" || ((item.decision.action === "approved" || item.decision.action === "countered") && work?.team_response_status === "pending"));
      }
      if (category === "payment_approval_update") {
        const payable = payablesById.get(item.request.target_id);
        const newerPayable = allPayables.some(row => row.creator_work_id === workId && Date.parse(row.created_at || "") > Date.parse(payable?.created_at || item.notice.created_at || ""));
        return (item.decision.action === "approved" && payable?.status === "approved") || (item.decision.action === "rejected" && payable?.status === "rejected" && !newerPayable);
      }
      if (category === "ad_rights_approval_update") {
        const purchase = rightsById.get(item.request.target_id);
        const newerPurchase = allRightsPurchases.some(row => row.creator_work_id === workId && Date.parse(row.created_at || "") > Date.parse(purchase?.created_at || item.notice.created_at || ""));
        const hasInstallment = allPayables.some(row => row.rights_purchase_id === item.request.target_id);
        return (item.decision.action === "approved" && purchase?.status === "approved" && !hasInstallment) || (item.decision.action === "rejected" && purchase?.status === "rejected" && !newerPurchase);
      }
      return false;
    });
    if (!actionable.length) continue;
    active.add(category);
    actionIdsByCategory[category] = actionable.map(item => item.notice.id);
    const unreadIds = actionable.filter(item => !item.notice.seen_at).map(item => item.notice.id);
    if (unreadIds.length) unreadByCategory[category] = unreadIds;
    const latest = actionable.reduce((best, item) => !best || Date.parse(item.notice.created_at || "") > Date.parse(best.notice.created_at || "") ? item : best, null);
    latestByCategory[category] = { ...latest.notice, action: latest.decision?.action || null, request_id: latest.request?.id || null };
  }
  return { categories: [...active], unreadCategories: Object.keys(unreadByCategory), unreadByCategory, actionIdsByCategory, latest: latestByCategory };
}

async function listCreatorWorkDirectory(db, query = {}, actorId = null) {
  const { offset, limit } = pageOptions(query);
  const includeDetails = ["1", "true"].includes(String(query.includeDetails || "").toLowerCase());
  let workQuery = db.from("creator_works")
    .select("id, creator_profile_id, creator_account_id, creator_team, work_number, title, work_brief, deadline_date, status_changed_at, work_status, creator_settlement_status, accepted_offer_id, accepted_deal_id, negotiation_started, assigned_team_member_id, is_on_hold, hold_set_at, hold_set_by, hold_released_at, hold_released_by, founder_decision, founder_decision_type, founder_decision_by, founder_decision_at, founder_offer_price, founder_decision_note, team_response_status, team_response_by, team_response_at, team_counter_price, team_response_note, work_data, created_at, updated_at, archived_at, archived_by, archive_reason", { count: "exact" });
  if (!/^(?:1|true)$/i.test(String(query.includeArchived || ""))) workQuery = workQuery.is("archived_at", null);
  const result = checkDb(await workQuery
    .order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + limit - 1), "listWorks");
  const works = result.data || [];
  const unreadPromise = (async () => {
    const categoryByWork = new Map();
    if (!actorId || !works.length) return categoryByWork;
    const ids = works.map(work => work.id);
    const [intervalResult, noticeResult] = await Promise.all([
      db.from("creator_work_assignment_history").select("id, creator_work_id")
        .in("creator_work_id", ids).eq("assigned_team_member_id", actorId).is("ended_at", null),
      db.from("creator_work_update_notifications").select("id, creator_work_id, assignment_interval_id, source_kind, source_id, created_at, seen_at")
        .eq("recipient_id", actorId).in("creator_work_id", ids)
    ]);
    const intervals = checkDb(intervalResult, "workUpdateCues").data || [];
    if (!intervals.length) return categoryByWork;
    const activeIntervalIds = new Set(intervals.map(row => row.id));
    const notices = (checkDb(noticeResult, "workUpdateCues").data || [])
      .filter(notice => activeIntervalIds.has(notice.assignment_interval_id));
    const decisionIds = [...new Set(notices.filter(notice => notice.source_kind === "founder_decision").map(notice => notice.source_id).filter(Boolean))];
    const decisionsResult = decisionIds.length
      ? checkDb(await db.from("creator_approval_decisions").select("id, creator_approval_request_id, action, recorded_at").in("id", decisionIds), "workUpdateCues")
      : { data: [] };
    const requestIds = [...new Set((decisionsResult.data || []).map(decision => decision.creator_approval_request_id).filter(Boolean))];
    const requestsResult = requestIds.length
      ? checkDb(await db.from("creator_approval_requests").select("id, creator_work_id, request_kind, target_kind, target_id, status, requested_at").in("id", requestIds), "workUpdateCues")
      : { data: [] };
    const requests = requestsResult.data || [];
    const requestsById = new Map(requests.map(request => [request.id, request]));
    const payableIds = [...new Set(requests.filter(request => request.request_kind === "PAYMENT" && request.target_kind === "PAYABLE").map(request => request.target_id).filter(Boolean))];
    const rightsIds = [...new Set(requests.filter(request => request.request_kind === "AD_RIGHTS" && request.target_kind === "RIGHTS_PURCHASE").map(request => request.target_id).filter(Boolean))];
    const [payablesResult, rightsResult, allPayablesResult, allRightsResult] = await Promise.all([
      payableIds.length ? db.from("creator_payables").select("id, creator_work_id, rights_purchase_id, status, created_at").in("id", payableIds) : Promise.resolve({ data: [], error: null }),
      rightsIds.length ? db.from("creator_rights_purchases").select("id, creator_work_id, status, created_at").in("id", rightsIds) : Promise.resolve({ data: [], error: null }),
      db.from("creator_payables").select("id, creator_work_id, rights_purchase_id, status, created_at").in("creator_work_id", ids),
      db.from("creator_rights_purchases").select("id, creator_work_id, status, created_at").in("creator_work_id", ids)
    ]);
    const payables = checkDb(payablesResult, "workUpdateCues").data || [];
    const rightsPurchases = checkDb(rightsResult, "workUpdateCues").data || [];
    const allPayables = checkDb(allPayablesResult, "workUpdateCues").data || [];
    const allRightsPurchases = checkDb(allRightsResult, "workUpdateCues").data || [];
    const payablesById = new Map(payables.map(row => [row.id, row]));
    const rightsById = new Map(rightsPurchases.map(row => [row.id, row]));
    const decisionsById = new Map((decisionsResult.data || []).map(decision => [decision.id, decision]));
    const decisionCategories = new Map((decisionsResult.data || []).map(decision => {
      const kind = requestsById.get(decision.creator_approval_request_id)?.request_kind;
      const category = kind === "PRICE" ? "quotation_update"
        : kind === "AD_RIGHTS" ? "ad_rights_approval_update"
          : kind === "PAYMENT" ? "payment_approval_update" : null;
      return [decision.id, category];
    }));
    for (const notice of notices) {
      const category = notice.source_kind === "founder_decision" ? decisionCategories.get(notice.source_id) : null;
      const entry = categoryByWork.get(notice.creator_work_id) || { candidates: {}, unread: new Map(), latest: {}, unreadIds: [] };
      if (!notice.seen_at) entry.unreadIds.push(notice.id);
      if (category) {
        const decision = decisionsById.get(notice.source_id);
        const request = requestsById.get(decision?.creator_approval_request_id);
        const prior = entry.latest[category];
        if (!prior || Date.parse(notice.created_at || "") > Date.parse(prior.created_at || "")) {
          entry.latest[category] = { ...notice, action: decision?.action || null, request_id: request?.id || null };
        }
        entry.candidates[category] = [...(entry.candidates[category] || []), { notice, decision, request }];
        if (!notice.seen_at) entry.unread.set(category, [...(entry.unread.get(category) || []), notice.id]);
      }
      categoryByWork.set(notice.creator_work_id, entry);
    }
    for (const [workId, entry] of categoryByWork) {
      const work = works.find(row => row.id === workId);
      const state = resolveCreatorWorkUpdateState(work, entry.candidates, { payablesById, rightsById, allPayables, allRightsPurchases });
      entry.categories = state.categories;
      entry.unreadCategories = state.unreadCategories;
      entry.unreadByCategory = state.unreadByCategory;
      entry.actionIdsByCategory = state.actionIdsByCategory;
      entry.latest = state.latest;
      categoryByWork.set(workId, entry);
    }
    return categoryByWork;
  })();
  const workProfileIds = [...new Set(works.map(work => work.creator_profile_id).filter(Boolean))];
  const workAccountIds = [...new Set(works.map(work => work.creator_account_id).filter(Boolean))];
  const [updateStates, acceptedDealsResult, profilesResult, accountsResult, assignmentResult, approvedPayablesResult, approvedRightsResult, rightsInstallmentsResult] = works.length
    ? await Promise.all([
      unreadPromise,
      db.from("creator_accepted_deals")
        .select("id, creator_work_id, accepted_offer_id, accepted_total, creator_amount, ad_rights_amount, amount_status, allocation_status, transfer_reconciliation_status, source_kind")
        .in("creator_work_id", works.map(work => work.id)).eq("is_current", true).then(result => checkDb(result, "listWorks")),
      workProfileIds.length ? db.from("creator_profiles").select(includeDetails ? "*" : "id, name, instagram_username, creator_team, assigned_team_member_id, found_by_employee_id, recorded_by_employee_id, merged_into_creator_profile_id, archived_at")
        .in("id", workProfileIds).then(result => checkDb(result, "listWorks")) : Promise.resolve({ data: [] }),
      workAccountIds.length ? db.from("creator_accounts").select("id, creator_profile_id, instagram_username, instagram_profile_url, followers_count, updated_at")
        .in("id", workAccountIds).then(result => checkDb(result, "creatorAccounts")) : Promise.resolve({ data: [] }),
      includeDetails
        ? db.from("creator_work_assignment_history").select("id, creator_work_id, assigned_team_member_id, assigned_by, assigned_at, ended_at")
          .in("creator_work_id", works.map(work => work.id)).order("assigned_at", { ascending: true }).then(result => checkDb(result, "workAssignment"))
        : Promise.resolve({ data: [] }),
      db.from("creator_payables").select("id, creator_work_id, rights_purchase_id, amount, status, created_at")
        .in("creator_work_id", works.map(work => work.id)).eq("status", "approved")
        .then(result => checkDb(result, "approvedWorkPayables")),
      db.from("creator_rights_purchases").select("id, creator_work_id, source_kind, created_at")
        .in("creator_work_id", works.map(work => work.id)).eq("status", "approved")
        .then(result => checkDb(result, "approvedWorkRights")),
      db.from("creator_payables").select("rights_purchase_id")
        .in("creator_work_id", works.map(work => work.id)).not("rights_purchase_id", "is", null)
        .then(result => checkDb(result, "workRightsInstallments"))
    ])
    : [new Map(), { data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: [] }, { data: [] }];
  const acceptedDealsByWork = new Map((acceptedDealsResult.data || []).map(deal => [deal.creator_work_id, deal]));
  const profiles = profilesResult.data || [];
  const mergedToIds = [...new Set(profiles.map(profile => profile.merged_into_creator_profile_id).filter(Boolean))];
  const canonicalProfilesResult = mergedToIds.length
    ? checkDb(await db.from("creator_profiles").select(includeDetails ? "*" : "id, name, instagram_username, creator_team, assigned_team_member_id, found_by_employee_id, recorded_by_employee_id, merged_into_creator_profile_id, archived_at").in("id", mergedToIds), "listWorks")
    : { data: [] };
  const profileRows = [...profiles, ...(canonicalProfilesResult.data || [])];
  const accountRows = accountsResult.data || [];
  const assignmentRows = assignmentResult.data || [];
  const approvedPayablesByWork = new Map();
  for (const payable of approvedPayablesResult.data || []) {
    const rows = approvedPayablesByWork.get(payable.creator_work_id) || [];
    rows.push(payable);
    approvedPayablesByWork.set(payable.creator_work_id, rows);
  }
  const rightsWithInstallments = new Set((rightsInstallmentsResult.data || []).map(row => row.rights_purchase_id).filter(Boolean));
  const approvedRightsByWork = new Map();
  for (const purchase of approvedRightsResult.data || []) {
    // Imported historical rights have no payment history and must not create
    // an actionable payment-pending cue.
    if (purchase.source_kind === "legacy_import") continue;
    if (rightsWithInstallments.has(purchase.id)) continue;
    const rows = approvedRightsByWork.get(purchase.creator_work_id) || [];
    rows.push(purchase);
    approvedRightsByWork.set(purchase.creator_work_id, rows);
  }
  const employeeIds = [...new Set([
    ...profileRows.flatMap(profile => [profile.assigned_team_member_id, profile.found_by_employee_id, profile.recorded_by_employee_id]),
    ...works.flatMap(work => [work.assigned_team_member_id, work.team_response_by]),
    ...assignmentRows.flatMap(row => [row.assigned_team_member_id, row.assigned_by])
  ].filter(Boolean))];
  const employeeRows = employeeIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", employeeIds), "assignee").data || []
    : [];
  const employeeNames = new Map(employeeRows.map(employee => [employee.id, employee.employee_name]));
  const assignedProfiles = profileRows.map(profile => ({
    ...profile,
    assigned_team_member_name: profile.assigned_team_member_id ? employeeNames.get(profile.assigned_team_member_id) || null : null,
    found_by_employee_name: profile.found_by_employee_id ? employeeNames.get(profile.found_by_employee_id) || "Former team member" : null,
    recorded_by_employee_name: profile.recorded_by_employee_id ? employeeNames.get(profile.recorded_by_employee_id) || "Former team member" : null
  }));
  const profilesById = new Map(assignedProfiles.map(profile => [profile.id, profile]));
  const accountsById = new Map(accountRows.map(account => [account.id, account]));
  const responseNames = employeeNames;
  const historyNames = employeeNames;
  const assignmentsByWork = new Map();
  for (const row of assignmentRows) {
    if (!assignmentsByWork.has(row.creator_work_id)) assignmentsByWork.set(row.creator_work_id, []);
    assignmentsByWork.get(row.creator_work_id).push({
      ...row,
      assigned_team_member_name: row.assigned_team_member_id ? historyNames.get(row.assigned_team_member_id) || "Former team member" : null,
      assigned_by_name: row.assigned_by ? historyNames.get(row.assigned_by) || "Former team member" : null
    });
  }
  return {
    data: works.map(work => ({
      ...work,
      assigned_team_member_name: work.assigned_team_member_id ? employeeNames.get(work.assigned_team_member_id) || null : null,
      found_by_employee_name: work.found_by_employee_id ? employeeNames.get(work.found_by_employee_id) || "Former team member" : null,
      recorded_by_employee_name: work.recorded_by_employee_id ? employeeNames.get(work.recorded_by_employee_id) || "Former team member" : null
    })).map(work => {
      const sourceSnapshot = work.work_data && typeof work.work_data === "object" && !Array.isArray(work.work_data) ? work.work_data : {};
      const acceptedDeal = acceptedDealsByWork.get(work.id) || null;
      const approvedPayables = approvedPayablesByWork.get(work.id) || [];
      const approvedRightsAwaitingInstallment = approvedRightsByWork.get(work.id) || [];
      const latestApprovedPayable = approvedPayables.reduce((latest, payable) =>
        !latest || Date.parse(payable.created_at || "") > Date.parse(latest.created_at || "") ? payable : latest, null);
      const latestApprovedRights = approvedRightsAwaitingInstallment.reduce((latest, purchase) =>
        !latest || Date.parse(purchase.created_at || "") > Date.parse(latest.created_at || "") ? purchase : latest, null);
      const { work_data: _workData, ...directoryWork } = work;
      return {
        ...directoryWork,
        approved_unpaid_payable_count: approvedPayables.length,
        approved_unpaid_payable_total: approvedPayables.reduce((sum, payable) => sum + (Number(payable.amount) || 0), 0),
        approved_unpaid_payables: approvedPayables.map(payable => ({
          id: payable.id,
          amount: payable.amount,
          rights_purchase_id: payable.rights_purchase_id || null,
          created_at: payable.created_at
        })),
        latest_approved_payable_at: latestApprovedPayable?.created_at || null,
        approved_ad_rights_awaiting_installment_count: approvedRightsAwaitingInstallment.length,
        latest_approved_ad_rights_at: latestApprovedRights?.created_at || null,
        has_unread_work_update: Boolean(updateStates.get(work.id)?.unreadIds?.length),
        unread_work_update_ids: updateStates.get(work.id)?.unreadIds || [],
        founder_update_categories: updateStates.get(work.id)?.categories || [],
        unread_founder_update_categories: updateStates.get(work.id)?.unreadCategories || [],
        founder_update_ids_by_category: updateStates.get(work.id)?.unreadByCategory || {},
        founder_update_action_ids_by_category: updateStates.get(work.id)?.actionIdsByCategory || {},
        founder_update_latest_by_category: updateStates.get(work.id)?.latest || {},
        work_status: creatorWorkStatus(work),
        accepted_offer_total: acceptedDeal?.accepted_total ?? null,
        accepted_deal: acceptedDeal,
        creator: profilesById.get(profilesById.get(work.creator_profile_id)?.merged_into_creator_profile_id)
          || profilesById.get(work.creator_profile_id) || null,
        creator_account: accountsById.get(work.creator_account_id) || null,
        original_creator_profile_id: work.creator_profile_id,
        negotiation_decision: work.founder_decision === "pending" ? "awaiting_founder_confirmation"
          : work.team_response_status === "accepted" ? "team_accepted" : null,
        rejection_reason: work.rejection_reason || null,
        rejected_at: work.rejected_at || null,
        rejection_source: work.rejection_source || null,
        team_response_by_name: work.team_response_by ? responseNames.get(work.team_response_by) || "Former team member" : null,
        ...(includeDetails ? { assignment_history: assignmentsByWork.get(work.id) || [] } : {}),
        work_data: includeDetails ? sourceSnapshot : {
          work_date: sourceSnapshot.work_date || null,
          historical_import: sourceSnapshot.historical_import === true,
          payment_status: sourceSnapshot.payment_status || null,
          total_paid_amount: sourceSnapshot.total_paid_amount ?? null,
          paid_date: sourceSnapshot.paid_date || null,
          payment_invoice_path: sourceSnapshot.payment_invoice_path || null,
          payment_done_at: sourceSnapshot.payment_done_at || null,
          execution_saved_at: sourceSnapshot.execution_saved_at || null,
          rejection_reason: sourceSnapshot.rejection_reason || null
        }
      };
    }),
    total: result.count || 0,
    hasMore: offset + works.length < (result.count || 0)
  };
}

function creatorWorkDirectoryPaymentState(work) {
  if (["unpaid", "partially_paid", "fully_paid"].includes(work?.creator_settlement_status)) return work.creator_settlement_status;
  if (work?.payment_done_at || work?.work_data?.payment_done_at) return "fully_paid";
  if (work?.work_status === "payment_pending" || work?.payment_invoice_path || work?.work_data?.payment_invoice_path) return "payment_pending";
  return null;
}

function creatorWorkDirectoryIsFullyPaid(work) {
  return creatorWorkDirectoryPaymentState(work) === "fully_paid" || work?.work_status === "payment_complete";
}

function creatorWorkDirectoryStatusKey(work) {
  if (work?.founder_decision === "pending") return "founder_pending";
  if (work?.founder_decision === "approved" && work?.team_response_status === "pending") return "founder_response";
  if (work?.payment_done_at || work?.work_data?.payment_done_at) return "payment_complete";
  if (work?.creator_settlement_status === "fully_paid") return "payment_complete";
  if (work?.work_status === "payment_pending" || work?.payment_invoice_path || work?.work_data?.payment_invoice_path) return "payment_pending";
  if (work?.work_status === "payment_complete") return work?.work_data?.execution_saved_at ? "execution_complete" : "not_started";
  return work?.work_status || "not_started";
}

function creatorWorkDirectoryIsComplete(work) {
  return ["cancelled", "rejected"].includes(creatorWorkDirectoryStatusKey(work)) || creatorWorkDirectoryIsFullyPaid(work);
}

function creatorWorkDirectoryIsOverdue(work, todayIST) {
  return Boolean(work?.deadline_date && !work?.archived_at && !creatorWorkDirectoryIsComplete(work)
    && /^\d{4}-\d{2}-\d{2}$/.test(work.deadline_date) && work.deadline_date < todayIST);
}

function creatorWorkDirectoryISTDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function creatorWorkDirectoryQueueCategories(work) {
  const categories = new Set(Array.isArray(work?.founder_update_categories) ? work.founder_update_categories : []);
  if (work?.founder_decision === "approved" && work?.founder_decision_type === "founder_offer" && work?.team_response_status === "pending") {
    categories.add("quotation_update");
  }
  if (Number(work?.approved_unpaid_payable_count) > 0) categories.add("payment_approval_update");
  if (Number(work?.approved_ad_rights_awaiting_installment_count) > 0) categories.add("ad_rights_approval_update");
  return [...categories];
}

function creatorWorkDirectoryHasPaymentPendingAction(work) {
  const paymentState = creatorWorkDirectoryPaymentState(work);
  const acceptedDeal = work?.accepted_deal;
  const hasActionableAcceptedDeal = Boolean(work?.accepted_offer_id || (
    work?.accepted_deal_id
    && acceptedDeal?.amount_status === "known"
    && acceptedDeal?.allocation_status === "itemized"
    && ["linked", "native_accepted", "handler_reconciled"].includes(acceptedDeal?.transfer_reconciliation_status)
  ));
  const outstandingDealPayment = ["unpaid", "partially_paid"].includes(paymentState)
    ? hasActionableAcceptedDeal
    : paymentState === "payment_pending";
  return outstandingDealPayment || Number(work?.approved_unpaid_payable_count) > 0
    || Number(work?.approved_ad_rights_awaiting_installment_count) > 0;
}

function creatorWorkDirectoryMatches(work, filters, todayIST) {
  const status = filters.status;
  const categories = creatorWorkDirectoryQueueCategories(work);
  const queueMatches = status === "founder_responded"
    ? categories.some(category => ["quotation_update", "ad_rights_approval_update"].includes(category))
    : status === "payment_pending" ? creatorWorkDirectoryHasPaymentPendingAction(work) : true;
  const creator = work.creator || {};
  const username = String(creator.instagram_username || "").toLowerCase().replace(/^@/, "");
  const searchMatches = !filters.search || [creator.name, creator.instagram_username, username && `@${username}`, work.title]
    .some(value => String(value || "").toLowerCase().includes(filters.search));
  const assignedKey = work.assigned_team_member_id || work.assigned_team_member_name || "unassigned";
  const createdDate = creatorWorkDirectoryISTDate(work.created_at);
  const statusMatches = ["all", "founder_responded", "payment_pending"].includes(status)
    || (status === "overdue" ? creatorWorkDirectoryIsOverdue(work, todayIST)
      : status === "payment_complete" ? creatorWorkDirectoryIsFullyPaid(work)
        : creatorWorkDirectoryStatusKey(work) === status);
  const acceptedTotal = work.accepted_offer_total == null ? null : Number(work.accepted_offer_total);
  return queueMatches && searchMatches && statusMatches
    && (filters.team === "all" || work.creator_team === filters.team)
    && (filters.assignee === "all" || String(assignedKey) === filters.assignee)
    && (filters.minCost === null && filters.maxCost === null
      || acceptedTotal !== null && Number.isFinite(acceptedTotal)
        && (filters.minCost === null || acceptedTotal >= filters.minCost)
        && (filters.maxCost === null || acceptedTotal <= filters.maxCost))
    && (!filters.dateFrom || (createdDate && createdDate >= filters.dateFrom))
    && (!filters.dateTo || (createdDate && createdDate <= filters.dateTo));
}

function creatorWorkDirectoryCounts(works, matchingWorks, todayIST) {
  const updates = { quotation_update: 0, ad_rights_approval_update: 0, payment_approval_update: 0, payment_pending: 0 };
  const status = {
    all: works.length, founder_responded: 0, payment_pending: 0, overdue: 0,
    founder_pending: 0, founder_response: 0, not_started: 0, approach_complete: 0,
    negotiation_complete: 0, execution_complete: 0, payment_complete: 0, rejected: 0, cancelled: 0
  };
  for (const work of works) {
    for (const category of creatorWorkDirectoryQueueCategories(work)) {
      if (!Object.hasOwn(updates, category)) continue;
      const actionIds = work.founder_update_action_ids_by_category?.[category] || [];
      const projectedCount = category === "payment_approval_update" ? Number(work.approved_unpaid_payable_count)
        : category === "ad_rights_approval_update" ? Number(work.approved_ad_rights_awaiting_installment_count) : 0;
      updates[category] += projectedCount > 0 ? projectedCount : actionIds.length || 1;
    }
    if (creatorWorkDirectoryHasPaymentPendingAction(work)) updates.payment_pending += 1;
    if (creatorWorkDirectoryIsOverdue(work, todayIST)) status.overdue += 1;
    const workStatus = creatorWorkDirectoryStatusKey(work);
    if (!["all", "founder_responded", "payment_pending", "payment_complete"].includes(workStatus) && Object.hasOwn(status, workStatus)) {
      status[workStatus] += 1;
    }
    if (creatorWorkDirectoryIsFullyPaid(work)) status.payment_complete += 1;
  }
  status.founder_responded = updates.quotation_update + updates.ad_rights_approval_update;
  status.payment_pending = updates.payment_pending;
  return {
    status,
    updates,
    matching: {
      pending: matchingWorks.filter(work => ["founder_pending", "founder_response"].includes(creatorWorkDirectoryStatusKey(work))).length,
      active: matchingWorks.filter(work => !work.archived_at && work.creator_profile_id && !creatorWorkDirectoryIsComplete(work)).length,
      paymentPending: matchingWorks.filter(creatorWorkDirectoryHasPaymentPendingAction).length
    }
  };
}

async function loadCreatorWorkDirectorySnapshot(db, actorId, includeArchived) {
  const works = [];
  let offset = 0;
  let hasMore = true;
  while (hasMore) {
    const page = await listCreatorWorkDirectory(db, {
      offset,
      limit: 100,
      includeArchived: includeArchived ? "1" : "0"
    }, actorId);
    works.push(...page.data);
    offset += page.data.length;
    hasMore = page.hasMore && page.data.length > 0;
  }
  works.sort((left, right) => Date.parse(right.created_at || "") - Date.parse(left.created_at || "")
    || String(right.id || "").localeCompare(String(left.id || "")));
  const now = Date.now();
  const todayIST = creatorWorkDirectoryISTDate(new Date(now));
  return {
    actorId: actorId == null ? null : String(actorId),
    works,
    counts: creatorWorkDirectoryCounts(works, works, todayIST),
    expiresAt: now + CREATOR_WORK_DIRECTORY_SNAPSHOT_TTL_MS
  };
}

async function listCreatorWorkDirectoryPage(db, query = {}, actorId = null) {
  const { offset, limit } = pageOptions({ ...query, limit: query.limit ?? 25 });
  if (limit > 25) throw new CreatorError("Work List pages are limited to 25 rows");
  const includeArchived = /^(?:1|true)$/i.test(String(query.includeArchived || ""));
  const ownerId = actorId == null ? null : String(actorId);
  const now = Date.now();
  for (const [key, record] of creatorWorkDirectorySnapshots) {
    if (record.expiresAt <= now) creatorWorkDirectorySnapshots.delete(key);
  }

  let snapshotId = typeof query.snapshot === "string" ? query.snapshot : "";
  let snapshot = snapshotId ? creatorWorkDirectorySnapshots.get(snapshotId) : null;
  if (!snapshot || snapshot.actorId !== ownerId || snapshot.includeArchived !== includeArchived || snapshot.expiresAt <= now) {
    snapshot = await loadCreatorWorkDirectorySnapshot(db, actorId, includeArchived);
    snapshot.includeArchived = includeArchived;
    snapshotId = randomUUID();
    while (creatorWorkDirectorySnapshots.size >= CREATOR_WORK_DIRECTORY_SNAPSHOT_LIMIT) {
      creatorWorkDirectorySnapshots.delete(creatorWorkDirectorySnapshots.keys().next().value);
    }
    creatorWorkDirectorySnapshots.set(snapshotId, snapshot);
  } else {
    snapshot.expiresAt = now + CREATOR_WORK_DIRECTORY_SNAPSHOT_TTL_MS;
    creatorWorkDirectorySnapshots.delete(snapshotId);
    creatorWorkDirectorySnapshots.set(snapshotId, snapshot);
  }

  const filters = {
    search: String(query.search || "").trim().toLowerCase(),
    status: String(query.status || "all"),
    team: String(query.team || "all"),
    assignee: String(query.assignee || "all"),
    dateFrom: /^\d{4}-\d{2}-\d{2}$/.test(String(query.dateFrom || "")) ? String(query.dateFrom) : "",
    dateTo: /^\d{4}-\d{2}-\d{2}$/.test(String(query.dateTo || "")) ? String(query.dateTo) : "",
    minCost: query.minCost === undefined || query.minCost === "" ? null : Number(query.minCost),
    maxCost: query.maxCost === undefined || query.maxCost === "" ? null : Number(query.maxCost)
  };
  if (!Number.isFinite(filters.minCost)) filters.minCost = null;
  if (!Number.isFinite(filters.maxCost)) filters.maxCost = null;
  const todayIST = creatorWorkDirectoryISTDate(new Date(now));
  const matchingWorks = snapshot.works.filter(work => creatorWorkDirectoryMatches(work, filters, todayIST));
  const data = matchingWorks.slice(offset, offset + limit);
  const matchingCounts = creatorWorkDirectoryCounts(snapshot.works, matchingWorks, todayIST).matching;
  return {
    data,
    total: matchingWorks.length,
    directoryTotal: snapshot.works.length,
    hasMore: offset + data.length < matchingWorks.length,
    snapshot: snapshotId,
    counts: { ...snapshot.counts, matching: matchingCounts }
  };
}

async function markCreatorWorkUpdatesSeen(db, workId, actorId, notificationIds) {
  creatorId(workId); creatorId(actorId);
  if (!Array.isArray(notificationIds) || notificationIds.length > 200) throw new CreatorError("Invalid update receipt", 400);
  notificationIds.forEach(creatorId);
  const result = await db.rpc("mark_creator_work_updates_seen", { p_work_id: workId, p_actor_id: actorId, p_notification_ids: notificationIds });
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Only the current handler can mark these updates seen", 403);
  return { updated: checkDb(result, "markCreatorWorkUpdatesSeen").data || 0 };
}

async function countCreatorPendingApprovals(db) {
  const kinds = ["PRICE", "AD_RIGHTS", "PAYMENT"];
  const counts = await Promise.all(kinds.map(kind => db.from("creator_approval_requests")
    .select("id", { count: "exact", head: true }).eq("status", "pending").eq("request_kind", kind)));
  return counts.reduce((sum, result) => sum + (checkDb(result, "countCreatorPendingApprovals").count || 0), 0);
}

async function listCreatorFounderDecisionQueue(db) {
  const result = checkDb(await db.from('creator_works')
    .select('id, creator_profile_id, work_number, assigned_team_member_id, title, work_status, work_data, accepted_offer_id, negotiation_started, founder_decision, founder_decision_type, founder_offer_price, founder_decision_note, team_response_status, team_counter_price, created_at, updated_at')
    .eq('founder_decision', 'pending').order('updated_at', { ascending: false }), 'listWorks');
  const pendingWorks = result.data || [];
  if (!pendingWorks.length) return [];
  const profileIdsForLatest = [...new Set(pendingWorks.map(work => work.creator_profile_id).filter(Boolean))];
  const pendingProfilesResult = profileIdsForLatest.length
    ? checkDb(await db.from('creator_profiles').select('id, last_work_number, merged_into_creator_profile_id')
      .in('id', profileIdsForLatest), 'listWorks')
    : { data: [] };
  const canonicalProfileIds = [...new Set((pendingProfilesResult.data || [])
    .map(profile => profile.merged_into_creator_profile_id || profile.id).filter(Boolean))];
  const [canonicalProfilesResult, mergedProfilesResult] = canonicalProfileIds.length
    ? await Promise.all([
      db.from('creator_profiles').select('id, last_work_number, merged_into_creator_profile_id').in('id', canonicalProfileIds),
      db.from('creator_profiles').select('id, last_work_number, merged_into_creator_profile_id').in('merged_into_creator_profile_id', canonicalProfileIds)
    ])
    : [{ data: [], error: null }, { data: [], error: null }];
  checkDb(canonicalProfilesResult, 'listWorks');
  checkDb(mergedProfilesResult, 'listWorks');
  const identityProfilesById = new Map([
    ...(pendingProfilesResult.data || []),
    ...(canonicalProfilesResult.data || []),
    ...(mergedProfilesResult.data || [])
  ].map(profile => [profile.id, profile]));
  const identityProfileIds = [...identityProfilesById.keys()];
  const identityWorksResult = identityProfileIds.length
    ? checkDb(await db.from('creator_works').select('id, creator_profile_id, work_number, created_at')
      .in('creator_profile_id', identityProfileIds), 'listWorks')
    : { data: [] };
  const latestWorkByCanonicalProfile = new Map();
  for (const work of identityWorksResult.data || []) {
    const profile = identityProfilesById.get(work.creator_profile_id);
    if (!profile || profile.last_work_number !== work.work_number) continue;
    const canonicalId = profile.merged_into_creator_profile_id || profile.id;
    const previous = latestWorkByCanonicalProfile.get(canonicalId);
    if (!previous || String(work.created_at || '') > String(previous.created_at || '')
        || (work.created_at === previous.created_at && String(work.id) > String(previous.id))) {
      latestWorkByCanonicalProfile.set(canonicalId, work);
    }
  }
  const works = pendingWorks.filter(work => {
    const profile = identityProfilesById.get(work.creator_profile_id);
    const canonicalId = profile?.merged_into_creator_profile_id || profile?.id;
    return canonicalId && latestWorkByCanonicalProfile.get(canonicalId)?.id === work.id;
  });
  if (!works.length) return [];
  const workIds = works.map(work => work.id);
  const [assignedWorks, profileRowsResult, offersResult, acceptedDealsResult] = await Promise.all([
    addCreatorAssigneeNames(db, works),
    db.from('creator_profiles').select('id, name, instagram_username, creator_team, assigned_team_member_id')
      .in('id', [...new Set(works.map(work => work.creator_profile_id))]).then(result => checkDb(result, 'listWorks')),
    db.from('creator_offers').select('id, creator_work_id, round_number, offer_party, total_amount, created_at')
      .in('creator_work_id', workIds).order('round_number', { ascending: true }).order('created_at', { ascending: true })
      .then(result => checkDb(result, 'listWorks')),
    db.from('creator_accepted_deals').select('creator_work_id, accepted_total').in('creator_work_id', workIds)
      .eq('is_current', true).then(result => checkDb(result, 'acceptedDeal'))
  ]);
  const creators = await addCreatorAssigneeNames(db, profileRowsResult.data || []);
  const creatorsById = new Map(creators.map(creator => [creator.id, creator]));
  const offersByWork = new Map();
  for (const offer of offersResult.data || []) {
    const rows = offersByWork.get(offer.creator_work_id) || [];
    rows.push(offer);
    offersByWork.set(offer.creator_work_id, rows);
  }
  const acceptedDealsByWork = new Map((acceptedDealsResult.data || []).map(deal => [deal.creator_work_id, deal]));
  return assignedWorks.map(work => {
    const workOffers = offersByWork.get(work.id) || [];
    const openingCreatorOffer = workOffers.find(offer => offer.offer_party === 'CREATOR') || null;
    const latestOffer = workOffers[workOffers.length - 1] || null;
    const acceptedDeal = acceptedDealsByWork.get(work.id) || null;
    const workData = work.work_data && typeof work.work_data === 'object' ? work.work_data : {};
    return {
      ...work,
      creator: creatorsById.get(work.creator_profile_id) || null,
      quote: {
        id: work.creator_profile_id,
        creator_profile_id: work.creator_profile_id,
        quotation: openingCreatorOffer?.total_amount ?? workData.creator_quoted_amount ?? null,
        accepted_quotation_price: acceptedDeal?.accepted_total ?? workData.final_amount ?? null,
        negotiated_rate: latestOffer?.total_amount ?? work.team_counter_price ?? null
      },
      team_counter_price: work.team_counter_price ?? latestOffer?.total_amount ?? null,
      founder_request_reason: work.founder_decision_note || work.founder_decision_type || null
    };
  });
}

async function listCreatorApprovalRequests(db, query = {}) {
  const { offset, limit } = pageOptions(query);
  const workId = query.creator_work_id ? creatorId(query.creator_work_id) : null;
  let requestQuery = db.from("creator_approval_requests")
    .select("id, creator_work_id, request_kind, target_kind, target_id, requested_by, requested_at, terms_snapshot, revision", { count: "exact" })
    .eq("status", "pending");
  if (workId) requestQuery = requestQuery.eq("creator_work_id", workId);
  const result = checkDb(await requestQuery.order("requested_at", { ascending: true }).order("id", { ascending: true })
    .range(offset, offset + limit - 1), "listCreatorApprovalRequests");
  const requests = result.data || [];
  const workIds = [...new Set(requests.map(request => request.creator_work_id))];
  const priceWorkIds = [...new Set(requests.filter(request => request.request_kind === "PRICE")
    .map(request => request.creator_work_id).filter(Boolean))];
  const payableIds = [...new Set(requests.filter(request => request.request_kind === "PAYMENT" && request.target_kind === "PAYABLE")
    .map(request => request.target_id).filter(Boolean))];
  const rightsPurchaseIds = [...new Set(requests.filter(request => request.request_kind === "AD_RIGHTS" && request.target_kind === "RIGHTS_PURCHASE")
    .map(request => request.target_id).filter(Boolean))];
  const [worksResult, offerRows, payableRows, rightsPurchaseRows, payableFiles] = workIds.length
    ? await Promise.all([
      db.from("creator_works").select("id, creator_profile_id, creator_account_id, work_number, title, creator_team, work_status, assigned_team_member_id")
        .in("id", workIds).then(result => checkDb(result, "listCreatorApprovalRequests")),
      priceWorkIds.length ? db.from("creator_offers")
        .select("id, creator_work_id, round_number, offer_party, content_amount, ad_rights_amount, total_amount, terms_snapshot, created_at")
        .in("creator_work_id", priceWorkIds).order("round_number", { ascending: true }).order("created_at", { ascending: true })
        .then(result => checkDb(result, "listCreatorApprovalRequests").data || []) : Promise.resolve([]),
      payableIds.length ? db.from("creator_payables").select("id, amount, creator_amount, ad_rights_amount, rights_purchase_id, handler_date, status, created_by, created_at")
        .in("id", payableIds).then(result => checkDb(result, "listCreatorApprovalRequests").data || []) : Promise.resolve([]),
      rightsPurchaseIds.length ? db.from("creator_rights_purchases").select("id, creator_work_id, purchase_kind, monthly_rate, whole_months, total_amount, execution_link, status, created_at")
        .in("id", rightsPurchaseIds).then(result => checkDb(result, "listCreatorApprovalRequests").data || []) : Promise.resolve([]),
      payableIds.length ? db.from("creator_payable_invoice_files").select("id, payable_id, file_name, content_type, file_size_bytes")
        .in("payable_id", payableIds).is("deleted_at", null).then(result => checkDb(result, "listCreatorApprovalRequests").data || []) : Promise.resolve([])
    ])
    : [{ data: [] }, [], [], [], []];
  const employeeIds = [...new Set((worksResult.data || []).map(work => work.assigned_team_member_id).filter(Boolean))];
  const profileIds = [...new Set((worksResult.data || []).map(work => work.creator_profile_id).filter(Boolean))];
  const [employeeRows, profilesResult] = await Promise.all([
    employeeIds.length
      ? db.from("employee_users").select("id, employee_name").in("id", employeeIds)
        .then(result => checkDb(result, "assignee").data || [])
      : Promise.resolve([]),
    profileIds.length
      ? db.from("creator_profiles").select("id, name, instagram_username, instagram_profile_url, creator_team, content_categories, content_language, location, followers_count, ads_running_currently, previously_worked, relationship_status, total_amount_spent, updated_at, merged_into_creator_profile_id")
        .in("id", profileIds).then(result => checkDb(result, "listCreatorApprovalRequests"))
      : Promise.resolve({ data: [] })
  ]);
  const employeeNames = new Map(employeeRows.map(row => [row.id, row.employee_name]));
  const hydratedWorks = (worksResult.data || []).map(work => ({ ...work,
    assigned_team_member_name: work.assigned_team_member_id ? employeeNames.get(work.assigned_team_member_id) || null : null
  }));
  const worksById = new Map(hydratedWorks.map(work => [work.id, work]));
  const profilesById = new Map((profilesResult.data || []).map(profile => [profile.id, profile]));
  const canonicalIds = [...new Set((profilesResult.data || []).map(profile => profile.merged_into_creator_profile_id).filter(Boolean))]
    .filter(id => !profilesById.has(id));
  if (canonicalIds.length) {
    const canonicalProfiles = checkDb(await db.from("creator_profiles").select("id, name, instagram_username, instagram_profile_url, creator_team, content_categories, content_language, location, followers_count, ads_running_currently, previously_worked, relationship_status, total_amount_spent, updated_at, merged_into_creator_profile_id")
      .in("id", canonicalIds), "listCreatorApprovalRequests").data || [];
    for (const profile of canonicalProfiles) profilesById.set(profile.id, profile);
  }
  const accountIds = [...new Set((worksResult.data || []).map(work => work.creator_account_id).filter(Boolean))];
  const accountRows = accountIds.length
    ? checkDb(await db.from("creator_accounts").select("id, creator_profile_id, instagram_username, instagram_profile_url, followers_count, updated_at")
      .in("id", accountIds), "listCreatorApprovalRequests").data || []
    : [];
  const accountsById = new Map(accountRows.map(account => [account.id, account]));
  const offersByWork = new Map();
  const offersById = new Map();
  for (const offer of offerRows) {
    offersById.set(offer.id, offer);
    if (!offersByWork.has(offer.creator_work_id)) offersByWork.set(offer.creator_work_id, []);
    offersByWork.get(offer.creator_work_id).push(offer);
  }
  const payablesById = new Map(payableRows.map(payable => [payable.id, payable]));
  const rightsPurchaseById = new Map(rightsPurchaseRows.map(purchase => [purchase.id, purchase]));
  const payableFilesById = new Map();
  for (const file of payableFiles) {
    if (!payableFilesById.has(file.payable_id)) payableFilesById.set(file.payable_id, []);
    payableFilesById.get(file.payable_id).push(file);
  }
  return {
    data: requests.map(request => {
      const work = worksById.get(request.creator_work_id) || null;
      const profile = work ? profilesById.get(work.creator_profile_id) || null : null;
      const creatorAccount = work ? accountsById.get(work.creator_account_id) || null : null;
      const workOffers = offersByWork.get(request.creator_work_id) || [];
      const requestedOffer = request.target_kind === "OFFER" ? offersById.get(request.target_id) || null : null;
      const latestCreatorOffer = [...workOffers].reverse().find(offer => offer.offer_party === "CREATOR") || null;
      const latestTeamOffer = [...workOffers].reverse().find(offer => offer.offer_party === "TEAM") || null;
      const latestFounderOffer = [...workOffers].reverse().find(offer => offer.offer_party === "FOUNDER") || null;
      const creatorOffer = requestedOffer?.offer_party === "CREATOR" ? requestedOffer : latestCreatorOffer;
      const ourOffer = requestedOffer && ["TEAM", "FOUNDER"].includes(requestedOffer.offer_party)
        ? requestedOffer
        : [...workOffers].reverse().find(offer => ["TEAM", "FOUNDER"].includes(offer.offer_party)
          && (!requestedOffer || offer.round_number < requestedOffer.round_number)) || null;
      return {
        ...request,
        work: work ? { ...work, creator_account: creatorAccount } : null,
        creator_offer: creatorOffer,
        our_offer: ourOffer,
        creator_rate_offer: latestCreatorOffer,
        team_rate_offer: latestTeamOffer,
        founder_rate_offer: latestFounderOffer,
        payable: payablesById.has(request.target_id) ? {
          ...payablesById.get(request.target_id),
          invoice_files: payableFilesById.get(request.target_id) || []
        } : null,
        rights_purchase: rightsPurchaseById.has(request.target_id) ? {
          ...rightsPurchaseById.get(request.target_id)
        } : null,
        creator: profile?.merged_into_creator_profile_id
          ? profilesById.get(profile.merged_into_creator_profile_id) || profile
          : profile
      };
    }),
    total: result.count || 0,
    hasMore: offset + requests.length < (result.count || 0)
  };
}

async function decideCreatorApprovalRequest(db, requestId, value, actorId) {
  creatorId(requestId);
  const input = objectInput(value, "Founder decision");
  const action = text(input.action, "Founder action", 20, true)?.toLowerCase();
  if (!["approved", "rejected", "countered"].includes(action)) throw new CreatorError("Choose approve, reject, or counter");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Founder identity is required", 403);
  let contentAmount = action === "countered" && input.content_amount != null && input.content_amount !== ""
    ? quoteMoney(input.content_amount, "Counter content amount") : null;
  let rightsAmount = action === "countered" && input.ad_rights_amount != null && input.ad_rights_amount !== ""
    ? quoteMoney(input.ad_rights_amount, "Counter AD Rights amount") : null;
  let commercialTerms = null;
  if (action === "countered" && input.commercial_terms != null) {
    try { commercialTerms = normalizeCommercialTerms(input.commercial_terms); }
    catch (error) { throw new CreatorError(error.message); }
    const splitContent = moneyCents(commercialTerms.pricing.content_total, "Counter content amount");
    const splitRights = moneyCents(commercialTerms.total_amount, "Counter total amount") - splitContent;
    if (contentAmount !== null && splitContent !== moneyCents(contentAmount, "Counter content amount")
      || rightsAmount !== null && splitRights !== moneyCents(rightsAmount, "Counter AD Rights amount")) {
      throw new CreatorError("Counter amounts must match the commercial terms total");
    }
    contentAmount = formatMoneyString(splitContent);
    rightsAmount = formatMoneyString(splitRights);
  }
  if (action === "countered" && contentAmount === null) throw new CreatorError("Enter a content amount or structured commercial terms for the counter-offer");
  const reason = text(input.reason, "Decision reason", 1000);
  const result = await db.rpc("decide_creator_approval_request_v2", {
    p_request_id: requestId,
    p_action: action,
    p_actor_id: actor,
    p_reason: reason,
    p_counter_content_amount: contentAmount,
    p_counter_ad_rights_amount: rightsAmount,
    p_counter_commercial_terms: commercialTerms
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Approval request not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Admin access required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Approval request changed; reload the queue", 409);
  return checkDb(result, "decideCreatorApprovalRequest").data;
}

async function submitCreatorOffer(db, workId, value, actorId) {
  creatorId(workId);
  const input = objectInput(value, "Creator offer");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const party = text(input.offer_party, "Offer party", 20, true)?.toUpperCase();
  if (!["CREATOR", "TEAM"].includes(party)) throw new CreatorError("Offer party must be CREATOR or TEAM");
  const approach = checkDb(await db.from("creator_work_approaches")
    .select("status, creator_quote_content_amount, creator_quote_ad_rights_amount")
    .eq("creator_work_id", workId).maybeSingle(), "creatorApproach").data;
  if (approach?.status !== "submitted") {
    throw new CreatorError("Submit Approach with the Creator Total first. It becomes the Creator's opening amount in Negotiation.", 409);
  }
  const openingOffer = checkDb(await db.from("creator_offers").select("id")
    .eq("creator_work_id", workId).eq("offer_party", "CREATOR")
    .order("round_number", { ascending: true }).limit(1).maybeSingle(), "creatorOffers").data;
  if (!openingOffer) {
    throw new CreatorError("The Creator opening amount from Approach is missing. Reload this work before continuing Negotiation.", 409);
  }
  let contentAmount = input.commercial_terms == null ? quoteMoney(input.content_amount, "Content amount") : null;
  if (contentAmount === null && input.commercial_terms == null) throw new CreatorError("Enter a content amount");
  let rightsAmount = input.ad_rights_amount == null || input.ad_rights_amount === ""
    ? null : quoteMoney(input.ad_rights_amount, "AD Rights amount");
  let pricingMode = text(input.pricing_mode || "PACKAGE", "Pricing mode", 20, true)?.toUpperCase();
  let terms = input.terms_snapshot == null ? {} : objectInput(input.terms_snapshot, "Offer terms");
  if (input.commercial_terms != null) {
    let commercialTerms;
    try {
      commercialTerms = normalizeCommercialTerms(input.commercial_terms);
    } catch (error) {
      if (error?.name !== "CommercialTermsError") throw error;
      throw new CreatorError(error.message);
    }
    const contentCents = moneyCents(commercialTerms.pricing.content_total, "Commercial content total");
    const totalCents = moneyCents(commercialTerms.total_amount, "Commercial total");
    contentAmount = formatMoneyString(contentCents);
    rightsAmount = formatMoneyString(totalCents - contentCents);
    pricingMode = commercialTerms.pricing.mode;
    terms = { ...terms, schema_version: commercialTerms.schema_version, commercial_terms: commercialTerms };
  }
  if (!["ITEMIZED", "PACKAGE", "MIXED"].includes(pricingMode)) throw new CreatorError("Pricing mode must be ITEMIZED, PACKAGE, or MIXED");
  const note = text(input.note, "Offer note", 1000);
  const result = await db.rpc("submit_creator_offer", {
    p_creator_work_id: workId,
    p_offer_party: party,
    p_content_amount: contentAmount,
    p_ad_rights_amount: rightsAmount,
    p_pricing_mode: pricingMode,
    p_terms_snapshot: terms,
    p_note: note,
    p_actor_id: actor
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator work not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Active employee required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Offer could not be saved", 409);
  return checkDb(result, "submitCreatorOffer").data;
}

async function listCreatorOffers(db, workId) {
  creatorId(workId);
  const [workResult, acceptedDealResult, offersResult] = await Promise.all([
    db.from("creator_works").select("id, accepted_offer_id, accepted_deal_id").eq("id", workId).maybeSingle(),
    db.from("creator_accepted_deals").select("accepted_offer_id, accepted_total").eq("creator_work_id", workId).eq("is_current", true).maybeSingle(),
    db.from("creator_offers")
      .select("id, creator_work_id, round_number, offer_party, created_by, content_amount, ad_rights_amount, total_amount, legacy_reported_total, pricing_mode, terms_snapshot, note, supersedes_offer_id, source_kind, created_at")
      .eq("creator_work_id", workId).order("round_number", { ascending: true }).order("created_at", { ascending: true })
  ]);
  const work = checkDb(workResult, "listCreatorOffers").data;
  if (!work) throw new CreatorError("Creator work not found", 404);
  const acceptedDeal = checkDb(acceptedDealResult, "acceptedDeal").data || null;
  const acceptedOfferId = acceptedDeal?.accepted_offer_id || work.accepted_offer_id || null;
  const offers = checkDb(offersResult, "listCreatorOffers").data || [];
  const actorIds = [...new Set(offers.map(offer => offer.created_by).filter(Boolean))];
  const ids = offers.map(offer => offer.id);
  const [actorsResult, requestsResult] = await Promise.all([
    actorIds.length ? db.from("employee_users").select("id, employee_name").in("id", actorIds) : Promise.resolve({ data: [], error: null }),
    ids.length ? db.from("creator_approval_requests")
      .select("id, target_id, status, requested_by, requested_at, decided_by, decided_at, decision_reason")
      .eq("target_kind", "OFFER").in("target_id", ids).order("requested_at", { ascending: true })
      : Promise.resolve({ data: [], error: null })
  ]);
  const actors = checkDb(actorsResult, "listCreatorOffers").data || [];
  const actorNames = new Map(actors.map(actor => [actor.id, actor.employee_name]));
  const requests = checkDb(requestsResult, "listCreatorOffers").data || [];
  const requestsByOffer = new Map();
  for (const request of requests) {
    if (!requestsByOffer.has(request.target_id)) requestsByOffer.set(request.target_id, []);
    requestsByOffer.get(request.target_id).push(request);
  }
  return offers.map(offer => ({
    ...offer,
    is_accepted: Boolean(acceptedOfferId && offer.id === acceptedOfferId),
    accepted_total: offer.id === acceptedOfferId ? acceptedDeal?.accepted_total ?? offer.total_amount : null,
    created_by_name: actorNames.get(offer.created_by) || (offer.created_by ? "Former team member" : "Name not recorded"),
    approval_requests: requestsByOffer.get(offer.id) || []
  }));
}

async function getCreatorWorkPendingPriceApproval(db, workId) {
  creatorId(workId);
  const result = checkDb(await db.from("creator_approval_requests")
    .select("id, target_kind, target_id, source_kind, requested_at")
    .eq("creator_work_id", workId).eq("request_kind", "PRICE").eq("status", "pending")
    .order("requested_at", { ascending: false }).limit(1).maybeSingle(), "listCreatorOffers");
  return result.data || null;
}

async function listCreatorPayables(db, workId, { includeRightsPurchases = false } = {}) {
  creatorId(workId);
  const work = checkDb(await db.from("creator_works").select("id, accepted_offer_id, accepted_deal_id, creator_settlement_status, assigned_team_member_id, founder_decision, team_response_status, archived_at")
    .eq("id", workId).maybeSingle(), "creatorPayable").data;
  if (!work) throw new CreatorError("Creator work not found", 404);
  const [acceptedDealResult, payableResult, balanceResult, allRightsPurchasesResult] = await Promise.all([
    db.from("creator_accepted_deals")
      .select("id, accepted_offer_id, accepted_total, creator_amount, ad_rights_amount, amount_status, allocation_status, transfer_reconciliation_status, source_kind, historical_only, source_snapshot")
      .eq("creator_work_id", workId).eq("is_current", true).maybeSingle(),
    db.from("creator_payables").select("id, creator_work_id, accepted_deal_id, accepted_offer_id, rights_purchase_id, amount, creator_amount, ad_rights_amount, handler_date, status, created_by, created_at, submitted_at, approved_by, approved_at, rejected_by, rejected_at, invalidated_by, invalidated_at, revision")
      .eq("creator_work_id", workId).order("created_at", { ascending: true }),
    db.from("creator_payable_balances").select("accepted_total, accepted_creator_total, accepted_ad_rights_total, paid_total, paid_creator_amount, paid_ad_rights_amount, reserved_total, outstanding_balance, outstanding_creator_amount, outstanding_ad_rights_amount, settlement_status, accepted_deal_id, amount_available, reconciliation_status")
      .eq("creator_work_id", workId).maybeSingle(),
    includeRightsPurchases
      ? db.from("creator_rights_purchases")
        .select("id, creator_work_id, purchase_kind, source_kind, monthly_rate, whole_months, total_amount, execution_link, status, created_by, created_at")
        .eq("creator_work_id", workId).order("created_at", { ascending: true })
      : Promise.resolve({ data: [], error: null })
  ]);
  const acceptedDeal = checkDb(acceptedDealResult, "creatorPayable").data || null;
  if (acceptedDeal?.accepted_offer_id) {
    const acceptedOfferResult = checkDb(await db.from("creator_offers")
      .select("terms_snapshot")
      .eq("id", acceptedDeal.accepted_offer_id)
      .eq("creator_work_id", workId)
      .maybeSingle(), "acceptedDeal");
    if (acceptedOfferResult.data?.terms_snapshot) acceptedDeal.accepted_terms_snapshot = acceptedOfferResult.data.terms_snapshot;
  }
  work.accepted_deal = acceptedDeal;
  const payables = checkDb(payableResult, "creatorPayable").data || [];
  const rightsPurchaseRows = checkDb(allRightsPurchasesResult, "creatorRightsPurchase").data || [];
  const rightsPurchaseIds = [...new Set([
    ...payables.map(payable => payable.rights_purchase_id),
    ...rightsPurchaseRows.map(purchase => purchase.id)
  ].filter(Boolean))];
  let rightsPurchaseLookupRows = rightsPurchaseRows;
  if (!includeRightsPurchases && rightsPurchaseIds.length) {
    const rightsPurchaseResult = await db.from("creator_rights_purchases")
      .select("id, monthly_rate, whole_months, total_amount, status").in("id", rightsPurchaseIds);
    rightsPurchaseLookupRows = checkDb(rightsPurchaseResult, "creatorPayable").data || [];
  }
  const rightsPurchasesById = new Map(rightsPurchaseLookupRows.map(row => [row.id, row]));
  const ledgerBalance = checkDb(balanceResult, "creatorPayable").data || null;
  const acceptedDealBalanceIsReconciled = Boolean(acceptedDeal && work.accepted_deal_id === acceptedDeal.id && (
    acceptedDeal.historical_only !== true
    && acceptedDeal.source_kind !== "handler_reconciliation"
    &&
    acceptedDeal.amount_status === "known"
    && acceptedDeal.allocation_status === "itemized"
    && ((acceptedDeal.source_kind === "native"
      && acceptedDeal.transfer_reconciliation_status === "native_accepted"
      && acceptedDeal.accepted_offer_id === work.accepted_offer_id)
      || (acceptedDeal.transfer_reconciliation_status === "linked"
        && acceptedDeal.accepted_offer_id === work.accepted_offer_id))
  ));
  const balance = acceptedDealBalanceIsReconciled
    ? { ...(ledgerBalance || {}), balance_available: true }
    : {
      ...(ledgerBalance || {}),
      accepted_total: acceptedDeal?.accepted_total ?? null,
      accepted_creator_total: acceptedDeal?.creator_amount ?? null,
      accepted_ad_rights_total: acceptedDeal?.ad_rights_amount ?? null,
      outstanding_balance: null,
      outstanding_creator_amount: null,
      outstanding_ad_rights_amount: null,
      settlement_status: acceptedDeal?.historical_only ? "historical_only" : "needs_reconciliation",
      balance_available: false
    };
  const ids = payables.map(payable => payable.id);
  const purchaseIds = rightsPurchaseRows.map(purchase => purchase.id);
  const [fileResult, paymentResult, requestResult, rightsRequestResult] = await Promise.all([
    ids.length ? db.from("creator_payable_invoice_files").select("id, payable_id, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at, deleted_by, deleted_at, delete_reason")
      .in("payable_id", ids).order("uploaded_at", { ascending: true }) : Promise.resolve({ data: [], error: null }),
    ids.length ? db.from("creator_payments").select("id, payable_id, amount, marked_paid_by, marked_paid_at, note").in("payable_id", ids)
      : Promise.resolve({ data: [], error: null }),
    ids.length ? db.from("creator_approval_requests").select("id, target_id, status, requested_by, requested_at, decided_by, decided_at, decision_reason")
      .eq("request_kind", "PAYMENT").in("target_id", ids) : Promise.resolve({ data: [], error: null }),
    includeRightsPurchases && purchaseIds.length ? db.from("creator_approval_requests")
      .select("id, target_id, status, requested_by, requested_at, decided_by, decided_at, decision_reason")
      .eq("request_kind", "AD_RIGHTS").eq("target_kind", "RIGHTS_PURCHASE").in("target_id", purchaseIds)
      : Promise.resolve({ data: [], error: null })
  ]);
  const files = checkDb(fileResult, "creatorPayable").data || [];
  const payments = checkDb(paymentResult, "creatorPayable").data || [];
  const requests = checkDb(requestResult, "creatorPayable").data || [];
  const rightsRequests = checkDb(rightsRequestResult, "creatorRightsPurchase").data || [];
  const employeeIds = [...new Set([
    work.assigned_team_member_id,
    ...payments.map(payment => payment.marked_paid_by)
  ].filter(Boolean))];
  const employeeRows = employeeIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", employeeIds), "creatorPayable").data || []
    : [];
  const employeeNames = new Map(employeeRows.map(row => [row.id, row.employee_name]));
  work.assigned_team_member_name = work.assigned_team_member_id
    ? employeeNames.get(work.assigned_team_member_id) || "Former team member" : null;
  const paymentActorNames = employeeNames;
  const filesByPayable = new Map();
  for (const file of files) {
    if (!filesByPayable.has(file.payable_id)) filesByPayable.set(file.payable_id, []);
    filesByPayable.get(file.payable_id).push(file);
  }
  const paymentsByPayable = new Map(payments.map(payment => [payment.payable_id, {
    ...payment,
    marked_paid_by_name: payment.marked_paid_by ? paymentActorNames.get(payment.marked_paid_by) || "Former team member" : "Name not recorded"
  }]));
  const requestsByPayable = new Map(requests.map(request => [request.target_id, request]));
  const payableRows = payables.map(payable => ({ ...payable,
    rights_purchase: payable.rights_purchase_id ? rightsPurchasesById.get(payable.rights_purchase_id) || null : null,
    invoice_files: filesByPayable.get(payable.id) || [],
    payment: paymentsByPayable.get(payable.id) || null,
    approval_request: requestsByPayable.get(payable.id) || null
  }));
  const rightsRequestsByPurchase = new Map(rightsRequests.map(request => [request.target_id, request]));
  const rightsPurchaseSummaries = includeRightsPurchases ? rightsPurchaseRows.map(purchase => {
    const installments = payableRows.filter(payable => payable.rights_purchase_id === purchase.id);
    const paidAmount = installments.reduce((sum, payable) => sum + (payable.payment ? Number(payable.payment.amount) || 0 : 0), 0);
    const reservedAmount = installments.reduce((sum, payable) => sum + (["draft", "pending", "approved", "paid"].includes(payable.status) ? Number(payable.amount) || 0 : 0), 0);
    return {
      ...purchase, report_included: false, installments,
      paid_amount: paidAmount,
      outstanding_balance: Math.max(0, Number(purchase.total_amount || 0) - paidAmount),
      reserved_amount: reservedAmount,
      available_balance: Math.max(0, Number(purchase.total_amount || 0) - reservedAmount),
      approval_request: rightsRequestsByPurchase.get(purchase.id) || null
    };
  }) : undefined;
  return {
    work,
    balance,
    data: payableRows,
    ...(includeRightsPurchases ? { rights_purchases: rightsPurchaseSummaries } : {})
  };
}

async function createCreatorPayable(db, workId, value, actorId) {
  creatorId(workId);
  const input = objectInput(value, "Creator payable");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const amount = quoteMoney(input.amount, "Installment amount");
  if (amount === null || Number(amount) <= 0) throw new CreatorError("Enter a positive installment amount");
  const handlerDate = dateOnly(currentIstDateOnly(), "Installment creation date", true);
  const rightsPurchaseId = input.rights_purchase_id == null || input.rights_purchase_id === ""
    ? null : creatorId(input.rights_purchase_id);
  const result = rightsPurchaseId
    ? await db.rpc("create_creator_rights_payable", {
      p_creator_work_id: workId, p_rights_purchase_id: rightsPurchaseId,
      p_amount: amount, p_handler_date: handlerDate, p_actor_id: actor
    })
    : await db.rpc("create_creator_payable_total", {
      p_creator_work_id: workId, p_amount: amount,
      p_handler_date: handlerDate, p_actor_id: actor
    });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator work not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Active employee required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Payable could not be created", 409);
  return checkDb(result, "createCreatorPayable").data;
}

async function listCreatorRightsPurchases(db, workId, preloadedPayables = null) {
  creatorId(workId);
  const work = preloadedPayables?.work || checkDb(await db.from("creator_works").select("id, accepted_offer_id")
    .eq("id", workId).maybeSingle(), "creatorRightsPurchase").data;
  if (!work) throw new CreatorError("Creator work not found", 404);
  const purchaseRows = checkDb(await db.from("creator_rights_purchases")
    .select("id, creator_work_id, purchase_kind, source_kind, monthly_rate, whole_months, total_amount, execution_link, status, created_by, created_at")
    .eq("creator_work_id", workId).order("created_at", { ascending: true }), "creatorRightsPurchase").data || [];
  const purchaseIds = purchaseRows.map(purchase => purchase.id);
  if (!purchaseIds.length) return { work, data: [] };
  const requestResult = await db.from("creator_approval_requests")
      .select("id, target_id, status, requested_by, requested_at, decided_by, decided_at, decision_reason")
      .eq("request_kind", "AD_RIGHTS").eq("target_kind", "RIGHTS_PURCHASE").in("target_id", purchaseIds);
  const requests = checkDb(requestResult, "creatorRightsPurchase").data || [];
  const requestsByPurchase = new Map(requests.map(request => [request.target_id, request]));
  const payableHistoryResult = preloadedPayables || await listCreatorPayables(db, workId);
  work.assigned_team_member_name = payableHistoryResult.work.assigned_team_member_name || null;
  const payableHistory = payableHistoryResult.data;
  return { work, data: purchaseRows.map(purchase => {
    const installments = payableHistory.filter(payable => payable.rights_purchase_id === purchase.id);
    const paidAmount = installments.reduce((sum, payable) => sum + (payable.payment ? Number(payable.payment.amount) || 0 : 0), 0);
    const reservedAmount = installments.reduce((sum, payable) => sum + (["draft", "pending", "approved", "paid"].includes(payable.status) ? Number(payable.amount) || 0 : 0), 0);
    return {
      ...purchase, report_included: false, installments,
      paid_amount: paidAmount,
      outstanding_balance: Math.max(0, Number(purchase.total_amount || 0) - paidAmount),
      reserved_amount: reservedAmount,
      available_balance: Math.max(0, Number(purchase.total_amount || 0) - reservedAmount),
      approval_request: requestsByPurchase.get(purchase.id) || null
    };
  }) };
}

async function getCreatorWorkPaymentSummary(db, workId) {
  const payables = await listCreatorPayables(db, workId, { includeRightsPurchases: true });
  // Payable rows already carry payment, invoice and approval details. The Work Details
  // rights panel only needs purchase terms and balance values; omit the same installments
  // nested a second time to keep this combined response smaller.
  const rightsPurchaseSummaries = (payables.rights_purchases || []).map(({ installments, ...purchase }) => purchase);
  return { work: payables.work, balance: payables.balance,
    data: payables.data, rights_purchases: rightsPurchaseSummaries };
}

async function createCreatorRightsPurchase(db, workId, value, actorId) {
  creatorId(workId);
  const input = objectInput(value, "AD Rights purchase");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const rate = quoteMoney(input.monthly_rate, "AD Rights monthly rate");
  if (rate === null || Number(rate) <= 0) throw new CreatorError("Enter a positive monthly AD Rights rate");
  const months = exactInteger(input.whole_months, "AD Rights duration");
  if (months === null || BigInt(months) < 1n || BigInt(months) > 1200n) throw new CreatorError("AD Rights duration must be between 1 and 1,200 whole months");
  const executionLink = httpUrl(input.execution_link, "Creator content or campaign URL", false);
  const result = await db.rpc("create_creator_rights_purchase", {
    p_creator_work_id: workId, p_monthly_rate: rate, p_whole_months: Number(months),
    p_execution_link: executionLink, p_actor_id: actor
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator work not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Active employee required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "AD Rights purchase could not be created", 409);
  return checkDb(result, "creatorRightsPurchase").data;
}

async function insertUniqueCreatorInvoiceAssociations(db, { table, ownerField, ownerId, rows, context }) {
  const requested = new Map();
  for (const row of rows) {
    const key = `${row.storage_bucket}\0${row.storage_path}`;
    if (!requested.has(key)) requested.set(key, row); // Keep the first filename for identical bytes in one owner set.
  }
  const loadExisting = async () => {
    const result = checkDb(await db.from(table)
      .select(`id, ${ownerField}, storage_bucket, storage_path, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at`)
      .eq(ownerField, ownerId).is("deleted_at", null), context);
    return new Map((result.data || []).map(row => [`${row.storage_bucket}\0${row.storage_path}`, row]));
  };
  let existing = await loadExisting();
  const inserted = new Map();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const missing = [...requested.entries()].filter(([key]) => !existing.has(key) && !inserted.has(key)).map(([, row]) => row);
    if (!missing.length) break;
    const result = await db.from(table).insert(missing)
      .select(`id, ${ownerField}, storage_bucket, storage_path, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at`);
    if (!result.error) {
      for (const row of result.data || []) inserted.set(`${row.storage_bucket}\0${row.storage_path}`, row);
      continue;
    }
    const isUniqueRace = result.error.code === "23505";
    if (!isUniqueRace) checkDb(result, context);
    // A concurrent request may win the owner/path index. Treat that as
    // idempotent only if a fresh read finds every requested path.
    existing = await loadExisting();
    if (attempt === 2 && [...requested.keys()].some(key => !existing.has(key) && !inserted.has(key))) {
      throw new CreatorError("Invoice attachments changed concurrently. Reload and retry.", 409);
    }
  }
  const unresolved = [...requested.keys()].filter(key => !existing.has(key) && !inserted.has(key));
  if (unresolved.length) throw new CreatorError("Invoice attachment could not be saved. Reload and retry.", 409);
  return [...requested.keys()].map(key => inserted.get(key) || existing.get(key));
}

async function submitCreatorRightsPurchase(db, purchaseId, actorId) {
  creatorId(purchaseId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const result = await db.rpc("submit_creator_rights_purchase", { p_rights_purchase_id: purchaseId, p_actor_id: actor });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "AD Rights purchase not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Only the purchase handler may submit it", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "AD Rights purchase could not be submitted", 409);
  return checkDb(result, "creatorRightsPurchase").data;
}

async function submitCreatorPayable(db, payableId, actorId) {
  creatorId(payableId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const result = await db.rpc("submit_creator_payable", { p_payable_id: payableId, p_actor_id: actor });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Payable not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Only the payable handler may submit it", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Payable could not be submitted", 409);
  return checkDb(result, "submitCreatorPayable").data;
}

async function discardCreatorPayable(db, payableId, actorId) {
  creatorId(payableId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const result = await db.rpc("discard_creator_payable", { p_payable_id: payableId, p_actor_id: actor });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Payable not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Only the handler may discard it", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Payable could not be discarded", 409);
  return checkDb(result, "discardCreatorPayable").data;
}

async function assertCreatorPayableInvoiceDraft(db, payableId) {
  creatorId(payableId);
  const payable = checkDb(await db.from("creator_payables").select("id, status")
    .eq("id", payableId).maybeSingle(), "creatorPayableInvoice").data;
  if (!payable) throw new CreatorError("Payable not found", 404);
  if (payable.status !== "draft") throw new CreatorError("Invoice set is frozen once the payment request is submitted", 409);
  return payable;
}

async function addCreatorPayableInvoiceFiles(db, payableId, files, actorId) {
  await assertCreatorPayableInvoiceDraft(db, payableId);
  if (!Array.isArray(files) || files.length < 1 || files.length > 50) throw new CreatorError("Upload between 1 and 50 invoice files");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Uploader identity is required", 403);
  const rows = files.map(file => ({
    payable_id: payableId, storage_bucket: file.storage_bucket, storage_path: file.storage_path,
    file_name: text(file.file_name, "Invoice file name", 255, true),
    content_type: text(file.content_type, "Invoice content type", 120, true),
    file_size_bytes: Number(file.file_size_bytes), uploaded_by: actor
  }));
  for (const row of rows) {
    if (!row.storage_bucket || !row.storage_path || !Number.isInteger(row.file_size_bytes) || row.file_size_bytes < 1 || row.file_size_bytes > 20 * 1024 * 1024) {
      throw new CreatorError("Each invoice file must be 20 MB or smaller");
    }
  }
  return insertUniqueCreatorInvoiceAssociations(db, { table: "creator_payable_invoice_files", ownerField: "payable_id",
    ownerId: payableId, rows, context: "creatorPayableInvoice" });
}

async function getCreatorPayableInvoicePath(db, payableId, fileId) {
  creatorId(payableId); creatorId(fileId);
  const result = checkDb(await db.from("creator_payable_invoice_files")
    .select("id, payable_id, storage_bucket, storage_path, file_name, content_type")
    .eq("id", fileId).eq("payable_id", payableId).is("deleted_at", null).maybeSingle(), "creatorPayableInvoice");
  if (!result.data) throw new CreatorError("Invoice file not found", 404);
  return { ...result.data, ...await resolveCreatorDocumentStorage(db, result.data.storage_bucket, result.data.storage_path, "creatorPayableInvoice") };
}

async function deleteCreatorPayableInvoice(db, payableId, fileId, actorId, reason) {
  creatorId(payableId); creatorId(fileId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Founder identity is required", 403);
  await assertCreatorPayableInvoiceDraft(db, payableId);
  const normalizedReason = text(reason, "Deletion note", 1000);
  const result = checkDb(await db.from("creator_payable_invoice_files").update({
    deleted_by: actor, deleted_at: new Date().toISOString(), delete_reason: normalizedReason
  }).eq("id", fileId).eq("payable_id", payableId).is("deleted_at", null)
    .select("id, storage_bucket, storage_path, file_name, deleted_at").maybeSingle(), "creatorPayableInvoice");
  if (!result.data) throw new CreatorError("Invoice file is already deleted or unavailable", 409);
  return result.data;
}

async function decideCreatorPayable(db, requestId, value, actorId) {
  creatorId(requestId);
  const input = objectInput(value, "Payment approval decision");
  const action = text(input.action, "Payment approval action", 20, true)?.toLowerCase();
  if (!["approved", "rejected"].includes(action)) throw new CreatorError("Choose approve or reject");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Founder identity is required", 403);
  const result = await db.rpc("decide_creator_payable", {
    p_request_id: requestId, p_action: action, p_actor_id: actor,
    p_reason: text(input.reason, "Decision reason", 1000)
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Payment request not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Admin access required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Payment request changed; reload the queue", 409);
  return checkDb(result, "decideCreatorPayable").data;
}

async function markCreatorPayablePaid(db, payableId, value, actorId) {
  creatorId(payableId);
  const input = objectInput(value || {}, "Payment settlement");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Founder identity is required", 403);
  const result = await db.rpc("mark_creator_payable_paid", {
    p_payable_id: payableId, p_actor_id: actor,
    p_note: text(input.note, "Payment note", 1000)
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Payable not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Admin access required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Payment could not be marked paid", 409);
  return checkDb(result, "markCreatorPayablePaid").data;
}

async function decideCreatorWork(db, id, value, actorId) {
  creatorId(id);
  const input = objectInput(value, "Founder decision");
  const action = text(input.action, "Founder action", 20, true)?.toLowerCase();
  if (!["accept", "renegotiate", "reject"].includes(action)) throw new CreatorError("Choose accept, renegotiate, or reject");
  const actor = actorId ? creatorId(actorId) : null;
  const pendingRequest = checkDb(await db.from("creator_approval_requests").select("id")
    .eq("creator_work_id", id).eq("request_kind", "PRICE").eq("status", "pending")
    .order("requested_at", { ascending: false }).limit(1).maybeSingle(), "listCreatorApprovalRequests").data;
  if (!pendingRequest) throw new CreatorError("No pending normalized Founder approval exists for this work", 409);
  const requestAction = action === "accept" ? "approved" : action === "renegotiate" ? "countered" : "rejected";
  const decision = await decideCreatorApprovalRequest(db, pendingRequest.id, {
    action: requestAction,
    reason: input.reason,
    content_amount: input.price,
    ad_rights_amount: input.ad_rights_amount,
    commercial_terms: input.commercial_terms
  }, actor);
  if (action === "reject") return { id, action, founder_decision: "rejected", approval_request: decision };
  if (action === "renegotiate") {
    let counterTotal = input.price;
    if (input.commercial_terms != null) {
      try { counterTotal = normalizeCommercialTerms(input.commercial_terms).total_amount; }
      catch (error) { throw new CreatorError(error.message); }
    }
    return { id, action, founder_decision: "approved", founder_offer_price: counterTotal, team_response_status: "pending", approval_request: decision };
  }
  return { id, action, founder_decision: "approved", team_response_status: "accepted", approval_request: decision };
}

async function respondToCreatorWorkOffer(db, id, value, actorId) {
  creatorId(id);
  const input = objectInput(value, "Team response");
  const action = text(input.action, "Team response", 20, true)?.toLowerCase();
  if (!["accept", "renegotiate"].includes(action)) throw new CreatorError("Choose accept or renegotiate");
  const actor = actorId ? creatorId(actorId) : null;
  const workResult = checkDb(await db.from("creator_works").select("id, founder_decision, founder_offer_price, founder_decision_type, team_response_status, negotiation_started").eq("id", id).maybeSingle(), "listWorks");
  const work = workResult.data;
  if (!work) throw new CreatorError("Creator work not found", 404);
  if (work.founder_decision !== "approved") throw new CreatorError("This work is not awaiting a team response", 409);
  const note = text(input.note, "Response note", 1000);
  const now = new Date().toISOString();
  if (action === "renegotiate") {
    const modernOffers = checkDb(await db.from("creator_offers").select("id")
      .eq("creator_work_id", id).in("offer_party", ["TEAM", "FOUNDER"]).limit(1), "creatorOffers");
    if (!modernOffers.data?.length) throw new CreatorError("The approved offer is missing from this work's normalized offer history", 409);
    if (input.commercial_terms != null) {
      let commercialTerms;
      try { commercialTerms = normalizeCommercialTerms(input.commercial_terms); }
      catch (error) { throw new CreatorError(error.message); }
      const contentCents = moneyCents(commercialTerms.pricing.content_total, "Counter content amount");
      const totalCents = moneyCents(commercialTerms.total_amount, "Counter total amount");
      const response = await db.rpc("respond_to_creator_offer_v2", {
        p_creator_work_id: id, p_action: action,
        p_content_amount: formatMoneyString(contentCents),
        p_ad_rights_amount: formatMoneyString(totalCents - contentCents),
        p_note: note, p_actor_id: actor, p_commercial_terms: commercialTerms
      });
      if (["23514", "22023", "40001"].includes(response.error?.code)) throw new CreatorError(response.error.message || "Creator response could not be saved", 409);
      return checkDb(response, "respondToCreatorOffer").data;
    }
    const price = quoteMoney(input.price, "Creator counter-price");
    if (price === null) throw new CreatorError("Enter the creator's counter-price");
    const rightsAmount = input.ad_rights_amount == null || input.ad_rights_amount === ""
      ? null : quoteMoney(input.ad_rights_amount, "Creator counter AD Rights amount");
    const response = await db.rpc("respond_to_creator_offer", {
      p_creator_work_id: id, p_action: action, p_content_amount: price,
      p_ad_rights_amount: rightsAmount, p_note: note, p_actor_id: actor
    });
    if (["23514", "22023", "40001"].includes(response.error?.code)) throw new CreatorError(response.error.message || "Creator response could not be saved", 409);
    return checkDb(response, "respondToCreatorOffer").data;
  }
  const offers = checkDb(await db.from("creator_offers").select("id, offer_party, total_amount, round_number")
    .eq("creator_work_id", id).in("offer_party", ["TEAM", "FOUNDER"])
    .order("round_number", { ascending: false }).limit(1), "creatorOffers").data || [];
  const currentOffer = offers[0];
  const founderCounterMatches = currentOffer?.offer_party === "FOUNDER"
    && Number(currentOffer.total_amount) === Number(work.founder_offer_price);
  if (work.team_response_status === "pending" || founderCounterMatches) {
    const response = await db.rpc("respond_to_creator_offer", {
      p_creator_work_id: id, p_action: action, p_content_amount: null,
      p_ad_rights_amount: null, p_note: note, p_actor_id: actor
    });
    if (["23514", "22023", "40001"].includes(response.error?.code)) throw new CreatorError(response.error.message || "Creator response could not be saved", 409);
    const result = checkDb(response, "respondToCreatorOffer").data || {};
    if (action === "accept") return {
      ...result, id, founder_decision: "approved", team_response_status: "accepted",
      work_status: "negotiation_complete", accepted_offer_id: result.accepted_offer_id || currentOffer?.id || null
    };
    return result;
  }
  throw new CreatorError("The approved offer is missing from this work's offer history", 409);
}

async function getCreatorWork(db, id) {
  creatorId(id);
  const result = checkDb(await db.from("creator_works").select("*").eq("id", id).maybeSingle(), "listWorks");
  if (!result.data) throw new CreatorError("Creator work not found", 404);
  const work = result.data;
  const [assignedWork] = await addCreatorAssigneeNames(db, [work]);
  const assignmentResult = checkDb(await db.from("creator_work_assignment_history")
    .select("id, assigned_team_member_id, assigned_by, assigned_at, ended_at")
    .eq("creator_work_id", id).order("assigned_at", { ascending: true }), "workAssignment");
  const assignmentRows = assignmentResult.data || [];
  const historyEmployeeIds = [...new Set(assignmentRows.flatMap(row => [row.assigned_team_member_id, row.assigned_by]).filter(Boolean))];
  const historyEmployees = historyEmployeeIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", historyEmployeeIds), "assignee")
    : { data: [] };
  const historyNames = new Map((historyEmployees.data || []).map(row => [row.id, row.employee_name]));
  const assignmentHistory = assignmentRows.map(row => ({
    ...row,
    assigned_team_member_name: row.assigned_team_member_id ? historyNames.get(row.assigned_team_member_id) || "Former team member" : null,
    assigned_by_name: row.assigned_by ? historyNames.get(row.assigned_by) || "Former team member" : null
  }));
  const workEventsResult = checkDb(await db.from("creator_work_events")
    .select("id, event_kind, changed_by, actor_attribution, occurred_at, before_snapshot, after_snapshot, reason")
    .eq("creator_work_id", id).order("occurred_at", { ascending: true }).order("id", { ascending: true }), "workHistory");
  const workEvents = workEventsResult.data || [];
  const eventActorIds = [...new Set(workEvents.map(event => event.changed_by).filter(Boolean))];
  const eventActors = eventActorIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", eventActorIds), "workHistory").data || []
    : [];
  const eventActorNames = new Map(eventActors.map(actor => [actor.id, actor.employee_name]));
  const eventHistory = workEvents.map(event => ({ ...event, changed_by_name: event.changed_by ? eventActorNames.get(event.changed_by) || "Former team member" : null }));
  const creator = work.creator_profile_id ? await getCreatorProfile(db, work.creator_profile_id) : null;
  const creatorAccount = work.creator_account_id
    ? checkDb(await db.from("creator_accounts").select("id, creator_profile_id, instagram_username, instagram_profile_url, followers_count, updated_at")
      .eq("id", work.creator_account_id).maybeSingle(), "creatorAccounts").data
    : null;
  const sourceSnapshot = work.work_data && typeof work.work_data === "object" ? work.work_data : {};
  const acceptedDealResult = checkDb(await db.from("creator_accepted_deals")
    .select("id, accepted_offer_id, accepted_total, creator_amount, ad_rights_amount, amount_status, allocation_status, transfer_reconciliation_status, source_kind, accepted_at, accepted_by, source_snapshot")
    .eq("creator_work_id", id).eq("is_current", true).maybeSingle(), "acceptedDeal");
  const acceptedDeal = acceptedDealResult.data || null;
  const offers = await listCreatorOffers(db, id);
  const acceptedOfferId = acceptedDeal?.accepted_offer_id || null;
  const acceptedOffer = offers.find(offer => offer.id === acceptedOfferId) || null;
  if (acceptedDeal && acceptedOffer?.terms_snapshot) acceptedDeal.accepted_terms_snapshot = acceptedOffer.terms_snapshot;
  const quotationRounds = offers.map(offer => {
    const latestRequest = [...(offer.approval_requests || [])]
      .sort((left, right) => String(right.requested_at || "").localeCompare(String(left.requested_at || "")))[0] || null;
    return {
      quotation_number: offer.round_number,
      price: offer.total_amount === null ? (offer.legacy_reported_total === null ? null : String(offer.legacy_reported_total)) : String(offer.total_amount),
      status: latestRequest?.status || (offer.id === acceptedOfferId ? "accepted" : "recorded"),
      at: offer.created_at,
      actor_id: offer.created_by,
      event_type: offer.source_kind === "legacy_import" ? "legacy_offer" : "offer",
      actor_name: offer.created_by_name,
      offer_by: offer.offer_party,
      decision: latestRequest?.status || null,
      decision_note: latestRequest?.decision_reason || offer.note || null
    };
  });
  const acceptedRoundSource = acceptedDeal?.source_snapshot?.accepted_quotation_number
    ?? sourceSnapshot.accepted_quotation_number;
  const acceptedQuotationNumber = acceptedRoundSource == null || acceptedRoundSource === ""
    ? acceptedOffer?.round_number ?? null
    : Number.isInteger(Number(acceptedRoundSource)) ? Number(acceptedRoundSource) : null;
  const acceptedQuotationPrice = acceptedDeal?.accepted_total ?? null;
  const approach = checkDb(await db.from("creator_work_approaches")
    .select("status, saved_at, submitted_at")
    .eq("creator_work_id", id).maybeSingle(), "creatorApproach").data;
  return {
    ...assignedWork,
    creator,
    creator_account: creatorAccount,
    assignment_history: assignmentHistory,
    work_events: eventHistory,
    work_data: sourceSnapshot,
    accepted_deal: acceptedDeal,
    work_status: creatorWorkStatus(assignedWork, sourceSnapshot),
    approach_status: approach?.status || null,
    approach_saved_at: approach?.submitted_at || approach?.saved_at || null,
    negotiation_details: {
      quotation_rounds: quotationRounds,
      accepted_quotation_number: acceptedQuotationNumber,
      accepted_quotation_price: acceptedQuotationPrice
    }
  };
}

async function getCreatorWorkAudit(db, id) {
  creatorId(id);
  const [workResult, eventsResult] = await Promise.all([
    db.from("creator_works").select("id, title, assigned_team_member_id, is_on_hold, hold_set_at, hold_set_by, archived_at, archive_reason")
      .eq("id", id).maybeSingle(),
    db.from("creator_work_events").select("id, event_kind, changed_by, actor_attribution, occurred_at, reason")
      .eq("creator_work_id", id).order("occurred_at", { ascending: true }).order("id", { ascending: true })
  ]);
  const work = checkDb(workResult, "workHistory").data;
  if (!work) throw new CreatorError("Creator work not found", 404);
  const events = checkDb(eventsResult, "workHistory").data || [];
  const employeeIds = [...new Set([
    work.assigned_team_member_id, work.hold_set_by,
    ...events.map(event => event.changed_by)
  ].filter(Boolean))];
  const employeeRows = employeeIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", employeeIds), "workHistory").data || []
    : [];
  const employeeNames = new Map(employeeRows.map(employee => [employee.id, employee.employee_name]));
  return {
    ...work,
    assigned_team_member_name: work.assigned_team_member_id ? employeeNames.get(work.assigned_team_member_id) || "Former team member" : null,
    hold_set_by_name: work.hold_set_by ? employeeNames.get(work.hold_set_by) || "Former team member" : null,
    work_events: events.map(event => ({
      ...event,
      changed_by_name: event.changed_by ? employeeNames.get(event.changed_by) || "Former team member" : null
    }))
  };
}

async function listCreatorProfileFollowups(db, profileId, query = {}) {
  creatorId(profileId);
  const { offset, limit } = pageOptions(query);
  const worksResult = checkDb(await db.from("creator_works")
    .select("id, work_number, title")
    .eq("creator_profile_id", profileId), "listWorks");
  const works = worksResult.data || [];
  const workIds = works.map(work => work.id);
  if (!workIds.length) return { data: [], total: 0, hasMore: false };
  const followupsResult = checkDb(await db.from("creator_work_followups")
    .select("*").in("creator_work_id", workIds).order("created_at", { ascending: false }), "listWorks");
  const followups = followupsResult.data || [];
  if (!followups.length) return { data: [], total: 0, hasMore: false };
  const followupIds = followups.map(row => row.id);
  const eventsResult = checkDb(await db.from("creator_work_followup_events")
    .select("*").in("followup_id", followupIds).order("occurred_at", { ascending: true }).order("id", { ascending: true }), "listWorks");
  const events = eventsResult.data || [];
  const actorIds = [...new Set([
    ...followups.flatMap(row => [row.created_by, row.completed_by, row.removed_by]),
    ...events.map(row => row.actor_id)
  ].filter(Boolean))];
  const actorRows = actorIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", actorIds), "assignee").data || []
    : [];
  const actorNames = new Map(actorRows.map(row => [row.id, row.employee_name]));
  const workById = new Map(works.map(work => [work.id, work]));
  const eventsByFollowup = new Map();
  for (const event of events) {
    const rows = eventsByFollowup.get(event.followup_id) || [];
    rows.push({ ...event, actor_name: actorNames.get(event.actor_id) || "Former team member" });
    eventsByFollowup.set(event.followup_id, rows);
  }
  const all = followups.map(row => {
    const work = workById.get(row.creator_work_id);
    return {
      ...row,
      creator_profile_id: profileId,
      influencer_id: profileId,
      topic_discussed: work?.title || null,
      quoted_price: null,
      discussion_notes: row.remark || null,
      contacted_at: row.created_at,
      next_followup_at: row.next_due_date || null,
      legacy_status: row.status,
      founder_price: null,
      price_history: [],
      final_price: null,
      finalized_at: row.completed_at || null,
      created_by_name: actorNames.get(row.created_by) || "Former team member",
      events: eventsByFollowup.get(row.id) || []
    };
  });
  const page = all.slice(offset, offset + limit);
  return { data: page, total: all.length, hasMore: offset + page.length < all.length };
}

async function listCreators(db, query = {}) {
  const team = query.team === undefined || query.team === "" || query.team === "all"
    ? "all"
    : creatorTeam(query.team, true);
  let profileIds = null;
  if (team !== "all") {
    const workTeam = team === "MARKETING" ? "PERFORMANCE" : team;
    const [workProfilesResult, directProfilesResult] = await Promise.all([
      db.from("creator_works").select("creator_profile_id").eq("creator_team", workTeam),
      db.from("creator_profiles").select("id").eq("creator_team", team)
    ]);
    const workProfiles = checkDb(workProfilesResult, "list").data || [];
    const directProfiles = checkDb(directProfilesResult, "list").data || [];
    profileIds = [...new Set([...workProfiles.map(row => row.creator_profile_id), ...directProfiles.map(row => row.id)].filter(Boolean))];
    if (!profileIds.length) return { data: [], total: 0, hasMore: false };
  }
  const page = await listCreatorProfiles(db, { ...query, summary: "1", _creatorProfileIds: profileIds });
  const projected = (page.data || []).map(profile => {
    const works = profile.works || [];
    const selectedWork = works.find(work => work.id === profile.latest_active_work?.id)
      || profile.latest_work || works[0] || null;
    const status = selectedWork?.work_status || "not_started";
    return {
      ...profile,
      id: profile.id,
      creator_profile_id: profile.id,
      creator_work_id: selectedWork?.id || null,
      approach_creator_work_id: selectedWork?.id || null,
      creator_team: selectedWork?.creator_team || profile.creator_team,
      assigned_team_member_id: selectedWork?.assigned_team_member_id || profile.assigned_team_member_id,
      work_status: status,
      quotation_status: status === "rejected" ? "declined"
        : selectedWork?.accepted_offer_id ? "accepted"
          : selectedWork?.founder_decision === "pending" || selectedWork?.negotiation_started ? "negotiating" : null,
      negotiation_completed: Boolean(selectedWork?.accepted_offer_id),
      payment_complete: selectedWork?.creator_settlement_status === "fully_paid",
      payment_history_complete: works.some(work => work.creator_settlement_status === "fully_paid"),
      works,
      work_count: profile.work_count || works.length,
      creator_teams: profile.creator_teams || [],
      latest_work: profile.latest_work || null,
      latest_active_work: profile.latest_active_work || null
    };
  });
  const named = await addCreatorAssigneeNames(db, projected);
  return { ...page, data: await addCreatorApproachWorkIds(db, named) };
}

async function addCreatorApproachWorkIds(db, creators) {
  const workIds = [...new Set(creators.map(creator => creator.creator_work_id
    || creator.latest_active_work?.id || creator.latest_work?.id).filter(Boolean))];
  if (!workIds.length) return creators;
  const approachesResult = checkDb(await db.from("creator_work_approaches")
    .select("creator_work_id, status, saved_at, submitted_at").in("creator_work_id", workIds), "list");
  const approachesByWorkId = new Map((approachesResult.data || []).map(row => [row.creator_work_id, row]));
  return creators.map(creator => {
    const workId = creator.creator_work_id || creator.latest_active_work?.id || creator.latest_work?.id || null;
    const approach = workId ? approachesByWorkId.get(workId) : null;
    return {
      ...creator,
      creator_profile_id: creator.creator_profile_id || creator.id,
      creator_work_id: workId,
      approach_creator_work_id: workId,
      ...(approach ? {
        approach_completed: approach.status === "submitted",
        approach_saved_at: approach.submitted_at || approach.saved_at || null
      } : {})
    };
  });
}

async function listDispatchProducts(db) {
  const result = checkDb(await db.from("product_map_items").select("component_name, db_price"), "list");
  const namesByKey = new Map();
  for (const row of result.data || []) {
    const name = typeof row?.component_name === "string" ? row.component_name.trim() : "";
    const price = Number(row?.db_price);
    if (name && Number.isFinite(price) && price >= 0 && !namesByKey.has(name.toLocaleLowerCase())) {
      namesByKey.set(name.toLocaleLowerCase(), { component_name: name, db_price: price.toFixed(2) });
    }
  }
  const products = [...namesByKey.values()];
  products.sort((left, right) => left.component_name.localeCompare(right.component_name, undefined, { sensitivity: "base" }));
  return products;
}

async function addCreatorAssigneeNames(db, creators) {
  const employeeIds = [...new Set(creators.flatMap(creator => [
    creator.assigned_team_member_id, creator.found_by_employee_id, creator.recorded_by_employee_id
  ]).filter(Boolean))];
  const result = employeeIds.length
    ? checkDb(await db.from("employee_users").select("id, employee_name").in("id", employeeIds), "list")
    : { data: [] };
  const names = new Map((result.data || []).map(employee => [employee.id, employee.employee_name]));
  return creators.map(creator => ({
    ...creator,
    location: creatorLocation(creator.location),
    assigned_team_member_name: creator.assigned_team_member_id
      ? names.get(creator.assigned_team_member_id) || null
      : null,
    found_by_employee_name: creator.found_by_employee_id ? names.get(creator.found_by_employee_id) || "Former team member" : null,
    recorded_by_employee_name: creator.recorded_by_employee_id ? names.get(creator.recorded_by_employee_id) || "Former team member" : null
  }));
}



async function getCreator(db, id) {
  const profile = await getCreatorProfile(db, creatorId(id));
  const works = await listCreatorWorks(db, profile.id);
  const selected = works.find(work => !creatorWorkIsClosed(work)) || works[0] || null;
  if (!selected) return { ...profile, id: profile.id, creator_profile_id: profile.id, creator_work_id: null, approach_creator_work_id: null };
  const work = await getCreatorWork(db, selected.id);
  return {
    ...profile,
    ...work,
    id: profile.id,
    creator_profile_id: profile.id,
    creator_work_id: work.id,
    approach_creator_work_id: work.id,
    creator_work: work,
    work_data: work.work_data || {}
  };
}

async function findCreatorByInstagramUsername(db, username) {
  const normalized = normalizeInstagramUsername(username);
  const profileResult = checkDb(await db.from("creator_profiles")
    .select("id, merged_into_creator_profile_id")
    .eq("instagram_username", normalized).maybeSingle(), "listProfiles");
  let profileId = profileResult.data?.merged_into_creator_profile_id || profileResult.data?.id || null;
  if (!profileId) {
    const accountResult = checkDb(await db.from("creator_accounts")
      .select("creator_profile_id").eq("instagram_username", normalized).maybeSingle(), "creatorAccounts");
    profileId = accountResult.data?.creator_profile_id || null;
  }
  if (!profileId) throw new CreatorError("Creator not found", 404);
  return getCreator(db, profileId);
}

async function getCreatorHistory(db, username) {
  const creator = await findCreatorByInstagramUsername(db, username);
  const profileId = creator.creator_profile_id || creator.id;
  const profilesResult = checkDb(await db.from("creator_profiles").select("id, name, instagram_username, instagram_profile_url, relationship_status")
    .eq("id", profileId).maybeSingle(), "history");
  const profile = profilesResult.data;
  if (!profile) throw new CreatorError("Creator not found", 404);
  const works = await listCreatorWorks(db, profileId);
  const workIds = works.map(work => work.id);
  if (!workIds.length) return { instagram_username: profile.instagram_username, total_records: 0, paid_records: 0,
    total_invoiced_creator_amount: "0.00", total_paid_creator_amount: "0.00", total_invoiced_ad_rights_amount: "0.00",
    total_paid_ad_rights_amount: "0.00", total_product_cost: "0.00", total_delivery_cost: "0.00", total_paid_amount: "0.00", records: [] };
  const [offersResult, dealsResult, executionsResult, rightsResult, payablesResult] = await Promise.all([
    db.from("creator_offers").select("id, creator_work_id, round_number, offer_party, total_amount, legacy_reported_total, created_at")
      .in("creator_work_id", workIds).order("round_number", { ascending: true }).order("created_at", { ascending: true }),
    db.from("creator_accepted_deals").select("id, creator_work_id, accepted_offer_id, accepted_total, creator_amount, ad_rights_amount, is_current")
      .in("creator_work_id", workIds).eq("is_current", true),
    db.from("creator_work_executions").select("creator_work_id, execution_date, products, execution_link, updated_at")
      .in("creator_work_id", workIds),
    db.from("creator_rights_purchases").select("id, creator_work_id, purchase_kind, monthly_rate, whole_months, total_amount, status")
      .in("creator_work_id", workIds),
    db.from("creator_payables").select("id, creator_work_id, amount, creator_amount, ad_rights_amount, rights_purchase_id, status")
      .in("creator_work_id", workIds)
  ]);
  const offers = checkDb(offersResult, "history").data || [];
  const deals = checkDb(dealsResult, "history").data || [];
  const executions = checkDb(executionsResult, "history").data || [];
  const rights = checkDb(rightsResult, "history").data || [];
  const payables = checkDb(payablesResult, "history").data || [];
  const offersByWork = new Map();
  for (const offer of offers) {
    const rows = offersByWork.get(offer.creator_work_id) || [];
    rows.push(offer);
    offersByWork.set(offer.creator_work_id, rows);
  }
  const dealByWork = new Map(deals.map(deal => [deal.creator_work_id, deal]));
  const executionByWork = new Map(executions.map(execution => [execution.creator_work_id, execution]));
  const rightsByWork = new Map();
  for (const purchase of rights) {
    const rows = rightsByWork.get(purchase.creator_work_id) || [];
    rows.push(purchase);
    rightsByWork.set(purchase.creator_work_id, rows);
  }
  const payablesByWork = new Map();
  for (const payable of payables) {
    const rows = payablesByWork.get(payable.creator_work_id) || [];
    rows.push(payable);
    payablesByWork.set(payable.creator_work_id, rows);
  }
  const toMoney = value => {
    if (value === null || value === undefined || value === "") return null;
    try { return fixedMoneyFromCents(moneyCents(String(value), "Amount") || 0n); } catch { return null; }
  };
  const records = works.map(work => {
    const data = work.work_data && typeof work.work_data === "object" ? work.work_data : {};
    const workOffers = offersByWork.get(work.id) || [];
    const creatorOffers = workOffers.filter(offer => offer.offer_party === "CREATOR");
    const firstOffer = creatorOffers[0] || null;
    const deal = dealByWork.get(work.id) || null;
    const acceptedOffer = workOffers.find(offer => offer.id === (deal?.accepted_offer_id || work.accepted_offer_id)) || null;
    const execution = executionByWork.get(work.id) || null;
    const workRights = rightsByWork.get(work.id) || [];
    const workPayables = payablesByWork.get(work.id) || [];
    const recordedPaidAmount = toMoney(data.total_paid_amount);
    const historicalPaidAmount = historicalPaidWorkAmount(work, data);
    const paidWorkPayables = workPayables.filter(row => row.status === "paid" && !row.rights_purchase_id);
    const paidRightsPayables = workPayables.filter(row => row.status === "paid" && row.rights_purchase_id);
    const paidCreatorAmount = recordedPaidAmount ?? (paidWorkPayables.length
      ? fixedMoneyFromCents(paidWorkPayables.reduce((sum, row) => sum + (moneyCents(String(row.creator_amount ?? row.amount ?? "0"), "Paid amount") || 0n), 0n))
      : historicalPaidAmount);
    const paidRightsAmount = paidRightsPayables.length
      ? fixedMoneyFromCents(paidRightsPayables.reduce((sum, row) => sum + (moneyCents(String(row.amount ?? row.ad_rights_amount ?? "0"), "Paid AD Rights") || 0n), 0n))
      : "0.00";
    const paidTotal = paidCreatorAmount === null ? null : fixedMoneyFromCents(
      (moneyCents(String(paidCreatorAmount), "Paid amount") || 0n) + (moneyCents(paidRightsAmount, "Paid AD Rights") || 0n));
    const quotedRights = workRights.filter(row => row.status !== "rejected" && row.status !== "cancelled")
      .reduce((sum, row) => sum + (moneyCents(String(row.total_amount ?? "0"), "AD Rights amount") || 0n), 0n);
    return {
      id: work.id,
      creator_profile_id: profileId,
      creator_work_id: work.id,
      name: profile.name,
      instagram_username: profile.instagram_username,
      instagram_profile_url: profile.instagram_profile_url,
      previously_worked: profile.relationship_status === "previously_worked" || profile.relationship_status === "currently_working",
      created_at: data.work_date || work.created_at,
      work_date: data.work_date || null,
      title: work.title,
      campaign_status: creatorWorkStatus(work),
      work_status: creatorWorkStatus(work),
      quotation_status: work.work_status === "rejected" ? "declined" : acceptedOffer ? "accepted" : null,
      approach_completed: Boolean(work.work_status && work.work_status !== "not_started"),
      negotiation_completed: Boolean(acceptedOffer || deal),
      execution_saved_at: execution?.updated_at || data.execution_date || null,
      payment_done_at: data.paid_date || (work.creator_settlement_status === "fully_paid" ? work.updated_at : null),
      payment_invoice_path: null,
      first_quote: toMoney(data.creator_quoted_amount ?? firstOffer?.total_amount ?? firstOffer?.legacy_reported_total),
      creator_quoted_amount: toMoney(data.creator_quoted_amount ?? firstOffer?.total_amount ?? firstOffer?.legacy_reported_total),
      quotation: toMoney(data.creator_quoted_amount ?? firstOffer?.total_amount ?? firstOffer?.legacy_reported_total),
      negotiated_rate: toMoney(data.final_amount ?? acceptedOffer?.total_amount ?? deal?.accepted_total),
      accepted_quotation_price: toMoney(data.final_amount ?? acceptedOffer?.total_amount ?? deal?.accepted_total),
      video_total: toMoney(data.video_total),
      videos: data.videos ?? null,
      photos: data.photos ?? null,
      stories: data.stories ?? null,
      execution_date: execution?.execution_date || data.execution_date || null,
      execution_product_cost: toMoney(execution?.product_cost ?? data.product_cost),
      execution_delivery_cost: toMoney(execution?.delivery_cost ?? data.delivery_cost),
      total_paid_amount: recordedPaidAmount,
      paid: work.creator_settlement_status === "fully_paid" || work.work_status === "payment_complete",
      paid_creator_amount: paidCreatorAmount,
      paid_ad_rights_amount: paidRightsAmount,
      paid_creator_spend: paidTotal,
      paid_total_amount: paidTotal,
      quoted_ad_rights_amount: fixedMoneyFromCents(quotedRights),
      invoiced_creator_amount: "0.00",
      invoiced_ad_rights_amount: "0.00",
      invoiced_creator_spend: "0.00",
      products: execution?.products ?? data.products ?? null,
      execution_links: data.execution_links || (execution?.execution_link ? [execution.execution_link] : [])
    };
  });
  const paidRecords = records.filter(row => row.paid);
  return {
    instagram_username: profile.instagram_username,
    total_records: records.length,
    paid_records: paidRecords.length,
    total_invoiced_creator_amount: sumMoneyRows(records, "invoiced_creator_spend"),
    total_paid_creator_amount: sumMoneyRows(records, "paid_creator_spend"),
    total_invoiced_ad_rights_amount: sumMoneyRows(records, "invoiced_ad_rights_amount"),
    total_paid_ad_rights_amount: sumMoneyRows(records, "paid_ad_rights_amount"),
    total_product_cost: sumMoneyRows(records, "execution_product_cost"),
    total_delivery_cost: sumMoneyRows(records, "execution_delivery_cost"),
    total_paid_amount: sumMoneyRows(records, "paid_total_amount"),
    records
  };
}

async function getCreatorProfileSpend(db, profileId) {
  creatorId(profileId);
  const identityIds = await getCreatorIdentityProfileIds(db, profileId);
  const workRows = checkDb(await db.from("creator_works")
    .select("id, work_status, creator_settlement_status, is_historical, work_data")
    .in("creator_profile_id", identityIds), "creatorSpend").data || [];
  if (!workRows.length) return { total_paid_creator_amount: "0.00" };
  const payables = checkDb(await db.from("creator_payables")
    .select("creator_work_id, amount, creator_amount, rights_purchase_id, status")
    .in("creator_work_id", workRows.map(work => work.id)).eq("status", "paid"), "creatorSpend").data || [];
  const paidByWork = new Map();
  for (const payable of payables) {
    const rows = paidByWork.get(payable.creator_work_id) || [];
    rows.push(payable);
    paidByWork.set(payable.creator_work_id, rows);
  }
  const money = value => {
    if (value === null || value === undefined || value === "") return null;
    try { return moneyCents(String(value), "Paid amount"); } catch { return null; }
  };
  let totalCents = 0n;
  for (const work of workRows) {
    const data = work.work_data && typeof work.work_data === "object" ? work.work_data : {};
    const workPayables = paidByWork.get(work.id) || [];
    const paidWorkPayables = workPayables.filter(row => !row.rights_purchase_id);
    const recordedAmount = money(data.total_paid_amount);
    let creatorAmount = recordedAmount;
    if (creatorAmount === null && paidWorkPayables.length) {
      creatorAmount = paidWorkPayables.reduce((sum, row) => sum + (money(row.creator_amount ?? row.amount) || 0n), 0n);
    }
    if (creatorAmount === null) {
      const historicalAmount = historicalPaidWorkAmount(work, data);
      creatorAmount = money(historicalAmount);
    }
    if (creatorAmount === null) continue;
    const rightsAmount = workPayables.filter(row => row.rights_purchase_id)
      .reduce((sum, row) => sum + (money(row.amount ?? row.ad_rights_amount) || 0n), 0n);
    totalCents += creatorAmount + rightsAmount;
  }
  return { total_paid_creator_amount: fixedMoneyFromCents(totalCents) };
}

async function saveCreatorAttachmentRow(query, context, outcome) {
  // A lost response can follow a committed update. Only remove files on a definite rejection.
  outcome.cleanupSafe = false;
  const result = await query.maybeSingle();
  if (result.error && result.status >= 400 && result.status < 500 && result.status !== 408) {
    outcome.cleanupSafe = true;
  }
  checkDb(result, context);
  if (!result.data) {
    outcome.cleanupSafe = true;
    throw new CreatorError("Creator not found", 404);
  }
  return result.data;
}

function creatorApproachRpcError(error) {
  if (!error) return;
  if (error.code === "P0002") throw new CreatorError(error.message || "Creator work not found", 404);
  if (error.code === "42501") throw new CreatorError(error.message || "Approach access is required", 403);
  if (["23514", "22023", "40001"].includes(error.code)) throw new CreatorError(error.message || "Approach changed; reload this work", 409);
  checkDb({ error }, "creatorApproach");
}

function normalizeWorkApproach(value, allowIncomplete = false) {
  let commercialTerms = null;
  if (value?.commercial_terms !== undefined && value?.commercial_terms !== null) {
    try {
      commercialTerms = normalizeCommercialTerms(value.commercial_terms, { allowIncomplete });
    } catch (error) {
      if (error?.name !== "CommercialTermsError") throw error;
      throw new CreatorError(error.message);
    }
    if (!allowIncomplete && commercialTerms.ad_rights.months < 1) {
      throw new CreatorError("AD Rights duration must be at least one month");
    }
  }
  const approachInput = commercialTerms && !value?.quote
    ? { ...value, quote: { videos: [{ video_cost: "0" }], ad_rights: [] } }
    : value;
  const approach = normalizeApproach(approachInput, { allowIncomplete });
  const contentCents = moneyCents(approach.video_total, "Creator quote content total") || 0n;
  const rightsCents = moneyCents(approach.ad_rights_total, "Creator quote AD Rights total") || 0n;
  const normalizedContentCents = commercialTerms
    ? moneyCents(commercialTerms.pricing.content_total, "Commercial content total") || 0n
    : contentCents;
  const normalizedRightsCents = commercialTerms
    ? (moneyCents(commercialTerms.total_amount, "Commercial total") || 0n) - normalizedContentCents
    : rightsCents;
  if (normalizedRightsCents < 0n) throw new CreatorError("Commercial AD Rights total cannot be negative");
  if (!allowIncomplete && normalizedContentCents + normalizedRightsCents <= 0n) throw new CreatorError("Creator quote must be greater than zero");
  return {
    approach_payload: {
      concept_idea: approach.approach_concept_idea,
      concept_link: approach.approach_concept_link,
      script_link: approach.approach_script_link,
      remarks: approach.approach_remarks,
      approach_date: approach.approach_date,
      approached_via: approach.approach_channels,
      quote: approach.first_quote,
      ...(commercialTerms ? { commercial_terms: commercialTerms } : {})
    },
    content_amount: formatMoneyString(normalizedContentCents),
    ad_rights_amount: formatMoneyString(normalizedRightsCents),
    quote: approach
  };
}

async function getCreatorWorkApproach(db, workId) {
  creatorId(workId);
  const result = checkDb(await db.from("creator_work_approaches").select("*")
    .eq("creator_work_id", workId).maybeSingle(), "creatorApproach");
  return result.data || {
    creator_work_id: workId, status: "empty", revision: 0,
    approach_payload: {}, communication_files: [],
    creator_quote_content_amount: "0.00", creator_quote_ad_rights_amount: "0.00"
  };
}

async function saveCreatorWorkApproach(db, workId, value, actorId, { submit = false } = {}, outcome = {}) {
  creatorId(workId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const normalized = normalizeWorkApproach(value, !submit);
  const uploadedFiles = normalizeApproachCommunicationFiles(value?.communication_files);
  const currentResult = checkDb(await db.from("creator_work_approaches")
    .select("status, revision, communication_files")
    .eq("creator_work_id", workId).maybeSingle(), "creatorApproach");
  const current = currentResult.data;
  if (current?.status === "submitted") throw new CreatorError("Submitted Approach and opening quote are immutable", 409);
  const retainIdsValue = value?.retain_communication_file_ids;
  const retainIds = retainIdsValue === undefined
    ? (current?.communication_files || []).map(file => file.id)
    : Array.isArray(retainIdsValue) ? retainIdsValue.map(id => text(id, "Communication file id", 80, true))
      : (() => { throw new CreatorError("Communication file IDs must be a list"); })();
  const retainedFiles = (current?.communication_files || []).filter(file => retainIds.includes(file.id));
  if (retainedFiles.length !== new Set(retainIds).size) throw new CreatorError("A saved communication file is no longer attached to this work", 409);
  const communicationFiles = [...retainedFiles, ...uploadedFiles];
  if (communicationFiles.length > 50) throw new CreatorError("Keep the communication file set to 50 files or fewer");
  const expectedRevision = value?.expected_revision == null || value.expected_revision === ""
    ? 0 : Number(value.expected_revision);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new CreatorError("Invalid Approach draft revision");
  const saved = await db.rpc("save_creator_work_approach_draft_normalized", {
    p_creator_work_id: workId,
    p_actor_id: actor,
    p_expected_revision: expectedRevision,
    p_approach_payload: normalized.approach_payload,
    p_communication_files: communicationFiles,
    p_content_amount: normalized.content_amount,
    p_ad_rights_amount: normalized.ad_rights_amount
  });
  creatorApproachRpcError(saved.error);
  outcome.persisted = true;
  if (!submit) return saved.data;
  const submitted = await db.rpc("submit_creator_work_approach_normalized", {
    p_creator_work_id: workId, p_actor_id: actor,
    p_expected_revision: saved.data?.revision
  });
  creatorApproachRpcError(submitted.error);
  return submitted.data;
}

async function getCreatorWorkApproachCommunicationFilePath(db, workId, fileId) {
  creatorId(workId);
  const id = text(fileId, "Communication file id", 80, true);
  const approach = checkDb(await db.from("creator_work_approaches")
    .select("status, communication_files").eq("creator_work_id", workId).maybeSingle(), "creatorApproach").data;
  if (!approach) throw new CreatorError("Approach file not found", 404);
  const file = (approach.communication_files || []).find(item => item.id === id);
  if (!file?.path) throw new CreatorError("Approach file not found", 404);
  const resolved = await resolveCreatorDocumentStorage(db, file.storage_bucket || "GlasafeOPS", file.path, "creatorApproach");
  return { ...file, ...resolved, path: resolved.storage_path };
}

function creatorExecutionRpcError(error) {
  if (!error) return;
  if (error.code === "P0002") throw new CreatorError(error.message || "Creator work not found", 404);
  if (error.code === "42501") throw new CreatorError(error.message || "Active employee required", 403);
  if (["23514", "22023", "40001"].includes(error.code)) throw new CreatorError(error.message || "Execution changed; reload this work", 409);
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code)) {
    throw new CreatorError("Creator Execution storage is not ready. Apply the current Creator Execution migrations before saving.", 503);
  }
  throw new CreatorError(error.message || "Creator Execution is unavailable", 500);
}

async function getCreatorWorkExecution(db, workId) {
  creatorId(workId);
  const [executionResult, filesResult, followupsResult, contractUpdatesResult] = await Promise.all([
    db.from("creator_work_executions").select("*").eq("creator_work_id", workId).maybeSingle(),
    db.from("creator_work_execution_contract_files")
      .select("id, creator_work_id, storage_bucket, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at")
      .eq("creator_work_id", workId).order("uploaded_at", { ascending: true }),
    db.from("creator_work_execution_followups").select("*")
      .eq("creator_work_id", workId).order("revision", { ascending: false }).limit(1),
    db.from("creator_work_execution_contract_updates")
      .select("id, creator_work_id, storage_bucket, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at")
      .eq("creator_work_id", workId).order("uploaded_at", { ascending: true })
  ]);
  const execution = checkDb(executionResult, "creatorExecution").data;
  const confirmedFiles = checkDb(filesResult, "creatorExecution").data || [];
  const followup = (checkDb(followupsResult, "creatorExecution").data || [])[0] || null;
  const updateFiles = checkDb(contractUpdatesResult, "creatorExecution").data || [];
  const files = [
    ...confirmedFiles.map(file => ({ ...file, source: "confirmed" })),
    ...updateFiles.map(file => ({ ...file, source: "update" }))
  ];
  return execution ? { ...execution, followup, contract_files: files } : {
    creator_work_id: workId, state: "empty", revision: 0, no_product: false,
    products: [], followup: null, contract_files: [], dispatch_snapshot: null
  };
}

async function saveCreatorWorkExecutionDraft(db, workId, value, actorId) {
  creatorId(workId);
  const input = objectInput(value, "Execution draft");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const noProduct = input.no_product === true || input.no_product === "true";
  let products = input.products;
  if (typeof products === "string") {
    try { products = JSON.parse(products); } catch { throw new CreatorError("Products must be valid JSON"); }
  }
  if (!Array.isArray(products)) throw new CreatorError("Products must be a list");
  if (products.length > 50) throw new CreatorError("Execution supports up to 50 product rows");
  const productRows = products.filter(row => {
    const product = row && typeof row === "object" ? row : {};
    return String(product.name ?? product.component_name ?? "").trim() !== "";
  }).map((row, index) => {
    const product = objectInput(row, `Product ${index + 1}`);
    const name = text(product.name ?? product.component_name, `Product ${index + 1} name`, 200, true);
    const quantityValue = exactInteger(product.quantity, `Quantity for ${name}`);
    const quantity = quantityValue === null ? null : Number(quantityValue);
    if (!quantity || quantity < 1 || quantity > 1000000) throw new CreatorError(`Quantity for ${name} must be between 1 and 1,000,000`);
    const unitPriceCents = moneyCents(product.unit_price, `Unit price for ${name}`);
    if (unitPriceCents === null || unitPriceCents < 0n) throw new CreatorError(`Enter a non-negative unit price for ${name}`);
    const lineTotalCents = unitPriceCents * BigInt(quantity);
    if (lineTotalCents > 999999999999n) throw new CreatorError(`Line total for ${name} is too large`);
    const source = product.source === "catalog" || product.source === "custom" ? product.source : null;
    return { name, quantity, unit_price: formatMoneyString(unitPriceCents), line_total: formatMoneyString(lineTotalCents), source };
  });
  if (noProduct && productRows.length) throw new CreatorError("No-product work cannot include dispatch products");
  const expectedRevision = input.expected_revision == null || input.expected_revision === "" ? 0 : Number(input.expected_revision);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new CreatorError("Invalid Execution draft revision");
  const executionLink = httpUrl(input.execution_link, "Execution Link", false);
  const executionDate = dateOnly(input.execution_date, "Execution Date");
  const dispatchDate = noProduct ? null : dateOnly(input.dispatch_date, "Dispatch Date");
  const dispatchAddress = noProduct ? null : text(input.dispatch_address, "Dispatch address", 1000);
  const courierName = noProduct ? null : text(input.courier_name, "Courier", 120);
  const awb = noProduct ? null : text(input.awb, "AWB", 120);
  const result = await db.rpc("save_creator_work_execution_draft", {
    p_creator_work_id: workId, p_expected_revision: expectedRevision, p_no_product: noProduct,
    p_execution_link: executionLink,
    p_execution_date: executionDate, p_products: productRows,
    p_dispatch_address: dispatchAddress, p_courier_name: courierName, p_awb: awb,
    p_dispatch_date: dispatchDate, p_actor_id: actor
  });
  creatorExecutionRpcError(result.error);
  return result.data;
}

async function ensureCreatorWorkExecutionForContractUpload(db, workId, actorId) {
  creatorId(workId);
  const readCurrent = async () => checkDb(await db.from("creator_work_executions")
    .select("state, revision").eq("creator_work_id", workId).maybeSingle(), "creatorExecution").data;
  let current = await readCurrent();
  if (!current) {
    try {
      current = await saveCreatorWorkExecutionDraft(db, workId, {
        expected_revision: 0, no_product: false, execution_link: "",
        execution_date: "", products: [], dispatch_address: "", courier_name: "", awb: "", dispatch_date: ""
      }, actorId);
    } catch (error) {
      // A concurrent contract upload may have created the empty draft first.
      try { current = await readCurrent(); } catch { throw error; }
      if (current?.state !== "draft") throw error;
    }
  }
  if (!current || !["draft", "confirmed"].includes(current.state)) {
    throw new CreatorError("Execution is not ready for contract files", 409);
  }
  return { state: current.state, revision: current.revision };
}

async function addCreatorWorkExecutionContractFiles(db, workId, files, actorId) {
  creatorId(workId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Uploader identity is required", 403);
  if (!Array.isArray(files) || !files.length || files.length > 50) throw new CreatorError("Select between 1 and 50 contract files");
  const current = checkDb(await db.from("creator_work_executions").select("state")
    .eq("creator_work_id", workId).maybeSingle(), "creatorExecution").data;
  if (!current) throw new CreatorError("Save the Execution draft before adding contracts", 409);
  const isUpdate = current.state === "confirmed";
  const table = isUpdate ? "creator_work_execution_contract_updates" : "creator_work_execution_contract_files";
  const existingFiles = checkDb(await db.from(table).select("id").eq("creator_work_id", workId), "creatorExecution").data || [];
  if (existingFiles.length + files.length > 50) {
    throw new CreatorError(isUpdate ? "Keep contract updates to 50 files or fewer" : "Keep the final contract set to 50 files or fewer");
  }
  const rows = files.map(file => ({
    creator_work_id: workId, storage_bucket: text(file.storage_bucket, "Contract storage bucket", 120, true),
    file_name: text(file.file_name, "Contract filename", 255, true),
    storage_path: text(file.storage_path, "Contract storage path", 1000, true),
    content_type: text(file.content_type || "application/octet-stream", "Contract content type", 120, true),
    file_size_bytes: Number(exactInteger(file.file_size_bytes, "Contract file size")), uploaded_by: actor
  }));
  const saved = checkDb(await db.from(table).insert(rows)
    .select("id, creator_work_id, storage_bucket, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at"), "creatorExecution").data || [];
  return saved.map(file => ({ ...file, source: isUpdate ? "update" : "confirmed" }));
}

async function getCreatorWorkExecutionContractPath(db, workId, fileId) {
  creatorId(workId);
  const id = text(fileId, "Contract file id", 80, true);
  let file = checkDb(await db.from("creator_work_execution_contract_files")
    .select("storage_bucket, storage_path").eq("creator_work_id", workId).eq("id", id).maybeSingle(), "creatorExecution").data;
  if (!file) file = checkDb(await db.from("creator_work_execution_contract_updates")
    .select("storage_bucket, storage_path").eq("creator_work_id", workId).eq("id", id).maybeSingle(), "creatorExecution").data;
  if (!file?.storage_path) throw new CreatorError("Contract file not found", 404);
  return { ...file, ...await resolveCreatorDocumentStorage(db, file.storage_bucket, file.storage_path, "creatorExecution") };
}

async function assertHistoricalCreatorWork(db, workId, context = "historicalDocument") {
  creatorId(workId);
  const work = checkDb(await db.from("creator_works").select("id, is_historical")
    .eq("id", workId).maybeSingle(), context).data;
  if (!work) throw new CreatorError("Work not found", 404);
  if (work.is_historical !== true) throw new CreatorError("Historical files can only be attached to historical work", 409);
  return work;
}

async function listCreatorWorkHistoricalDocuments(db, workId) {
  await assertHistoricalCreatorWork(db, workId);
  return checkDb(await db.from("creator_work_historical_documents")
    .select("id, creator_work_id, document_kind, file_name, content_type, file_size_bytes, uploaded_by, uploaded_at")
    .eq("creator_work_id", workId)
    .order("uploaded_at", { ascending: false }).order("id", { ascending: false }), "historicalDocument").data || [];
}

async function addCreatorWorkHistoricalDocuments(db, workId, documentKind, files, actorId) {
  await assertHistoricalCreatorWork(db, workId);
  const kind = String(documentKind || "").trim().toLowerCase();
  if (!["contract", "invoice", "other"].includes(kind)) throw new CreatorError("Choose Contract, Invoice or Other");
  if (!Array.isArray(files) || files.length < 1 || files.length > 50) throw new CreatorError("Select between 1 and 50 files");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Uploader identity is required", 403);
  const rows = files.map(file => {
    const size = Number(exactInteger(file.file_size_bytes, "File size"));
    if (size < 1 || size > 20 * 1024 * 1024) throw new CreatorError("Each file must be 20 MB or smaller");
    return {
      creator_work_id: workId, document_kind: kind,
      storage_bucket: text(file.storage_bucket || "creator-private-documents", "Storage bucket", 120, true),
      storage_path: text(file.storage_path, "Storage path", 1000, true),
      file_name: text(file.file_name, "File name", 255, true),
      content_type: text(file.content_type || "application/octet-stream", "Content type", 120, true),
      file_size_bytes: size, uploaded_by: actor
    };
  });
  checkDb(await db.from("creator_work_historical_documents")
    .upsert(rows, { onConflict: "creator_work_id,document_kind,storage_bucket,storage_path", ignoreDuplicates: true }), "historicalDocument");
  return listCreatorWorkHistoricalDocuments(db, workId);
}

async function getCreatorWorkHistoricalDocumentPath(db, workId, fileId) {
  creatorId(workId); creatorId(fileId);
  await assertHistoricalCreatorWork(db, workId);
  const file = checkDb(await db.from("creator_work_historical_documents")
    .select("id, creator_work_id, document_kind, storage_bucket, storage_path, file_name, content_type")
    .eq("id", fileId).eq("creator_work_id", workId).maybeSingle(), "historicalDocument").data;
  if (!file?.storage_path) throw new CreatorError("Historical file not found", 404);
  return { ...file, ...await resolveCreatorDocumentStorage(db, file.storage_bucket, file.storage_path, "historicalDocument") };
}

function creatorExecutionFollowupRpcError(error) {
  if (!error) return;
  if (error.code === "P0002") throw new CreatorError(error.message || "Creator work not found", 404);
  if (error.code === "42501") throw new CreatorError(error.message || "Active employee required", 403);
  if (["23514", "22023", "22007", "40001", "23505"].includes(error.code)) {
    throw new CreatorError(error.message || "Execution details changed; reload this work", 409);
  }
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code)) {
    throw new CreatorError("Execution follow-up updates are not ready. Apply creator_v2/094_creator_execution_followup_updates.sql before saving.", 503);
  }
  throw new CreatorError(error.message || "Execution details could not be saved", 500);
}

async function saveCreatorWorkExecutionFollowup(db, workId, value, actorId) {
  creatorId(workId);
  const input = objectInput(value, "Execution update");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const expectedRevision = input.expected_revision == null || input.expected_revision === "" ? 0 : Number(input.expected_revision);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new CreatorError("Invalid Execution update revision");
  const noProduct = input.no_product === true || input.no_product === "true";
  let products = input.products;
  if (typeof products === "string") {
    try { products = JSON.parse(products); } catch { throw new CreatorError("Products must be valid JSON"); }
  }
  if (!Array.isArray(products)) throw new CreatorError("Products must be a list");
  if (products.length > 50) throw new CreatorError("Execution supports up to 50 product rows");
  const productRows = products.filter(row => {
    const product = row && typeof row === "object" ? row : {};
    return String(product.name ?? "").trim() !== "";
  }).map((row, index) => {
    const product = objectInput(row, `Product ${index + 1}`);
    const name = text(product.name, `Product ${index + 1} name`, 200, true);
    const quantityValue = exactInteger(product.quantity, `Quantity for ${name}`);
    const quantity = quantityValue === null ? null : Number(quantityValue);
    if (!quantity || quantity < 1 || quantity > 1000000) throw new CreatorError(`Quantity for ${name} must be between 1 and 1,000,000`);
    return { name, quantity };
  });
  if (noProduct && productRows.length) throw new CreatorError("No-product work cannot include dispatch products");
  const executionLink = httpUrl(input.execution_link, "Execution Link", false);
  const executionDate = dateOnly(input.execution_date, "Execution Date");
  const dispatchDate = noProduct ? null : dateOnly(input.dispatch_date, "Dispatch Date");
  const dispatchAddress = noProduct ? null : text(input.dispatch_address, "Dispatch address", 1000);
  const courierName = noProduct ? null : text(input.courier_name, "Courier", 120);
  const awb = noProduct ? null : text(input.awb, "AWB", 120);
  const result = await db.rpc("save_creator_work_execution_followup", {
    p_creator_work_id: workId, p_expected_revision: expectedRevision, p_no_product: noProduct,
    p_execution_link: executionLink,
    p_execution_date: executionDate, p_products: productRows,
    p_dispatch_address: dispatchAddress, p_courier_name: courierName, p_awb: awb,
    p_dispatch_date: dispatchDate, p_actor_id: actor
  });
  creatorExecutionFollowupRpcError(result.error);
  return result.data;
}

async function confirmCreatorWorkExecution(db, workId, value, actorId) {
  creatorId(workId);
  const input = objectInput(value, "Execution confirmation");
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Recorder identity is required", 403);
  const expectedRevision = Number(input.expected_revision);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new CreatorError("Invalid Execution draft revision");
  const executionResult = await db.from("creator_work_executions")
    .select("state, revision, no_product, products")
    .eq("creator_work_id", workId).maybeSingle();
  const execution = checkDb(executionResult, "creatorExecution").data;
  if (!execution || execution.state !== "draft" || execution.revision !== expectedRevision) {
    throw new CreatorError("Execution changed; reload this work before confirming", 409);
  }
  if (!execution.no_product) {
    const products = Array.isArray(execution.products) ? execution.products : [];
    if (products.some(product => !["catalog", "custom"].includes(product?.source))) {
      throw new CreatorError("Choose Catalog or Custom for every existing product before confirming Execution", 409, "EXECUTION_PRODUCT_SOURCE_REQUIRED");
    }
    const catalogProducts = await listDispatchProducts(db);
    const byName = new Map(catalogProducts.map(product => [product.component_name.toLocaleLowerCase(), product]));
    for (const product of products) {
      if (product.source !== "catalog") continue;
      const current = byName.get(String(product.name || "").trim().toLocaleLowerCase());
      const savedPrice = moneyCents(product.unit_price, `Unit price for ${product.name}`);
      const catalogPrice = current ? moneyCents(current.db_price, `Catalog price for ${product.name}`) : null;
      if (!current || savedPrice !== catalogPrice) {
        throw new CreatorError("Catalog prices changed. Review the refreshed product prices and confirm Execution again.", 409, "EXECUTION_CATALOG_PRICE_CHANGED");
      }
    }
  }
  const result = await db.rpc("confirm_creator_work_execution", {
    p_creator_work_id: workId, p_expected_revision: expectedRevision, p_actor_id: actor
  });
  creatorExecutionRpcError(result.error);
  return result.data;
}

function creatorFollowupRpcError(error) {
  if (!error) return;
  if (error.code === "P0002") throw new CreatorError(error.message || "Follow-up not found", 404);
  if (error.code === "42501") throw new CreatorError(error.message || "Active employee required", 403);
  if (["23514", "22023", "22007"].includes(error.code)) throw new CreatorError(error.message || "Follow-up changed; reload this work", 409);
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"].includes(error.code)) {
    throw new CreatorError("Work follow-ups are not ready. Apply backend/sql/creator_v2/012_creator_work_followups.sql during cutover.", 503);
  }
  throw new CreatorError(error.message || "Work follow-ups are unavailable", 500);
}

function creatorFollowupCheck(result) {
  creatorFollowupRpcError(result?.error);
  return result?.data;
}

async function listCreatorWorkFollowups(db, workId) {
  creatorId(workId);
  const work = creatorFollowupCheck(await db.from("creator_works").select("id").eq("id", workId).maybeSingle());
  if (!work) throw new CreatorError("Creator work not found", 404);
  const [itemsResult, eventsResult] = await Promise.all([
    db.from("creator_work_followups").select("*").eq("creator_work_id", workId).order("created_at", { ascending: false }),
    db.from("creator_work_followup_events").select("*").eq("creator_work_id", workId).order("occurred_at", { ascending: true }).order("id", { ascending: true })
  ]);
  const items = creatorFollowupCheck(itemsResult) || [];
  const events = creatorFollowupCheck(eventsResult) || [];
  const actorIds = [...new Set([...items.flatMap(row => [row.created_by, row.completed_by, row.removed_by]), ...events.map(row => row.actor_id)].filter(Boolean))];
  const actors = actorIds.length ? creatorFollowupCheck(await db.from("employee_users").select("id, employee_name").in("id", actorIds)) || [] : [];
  const names = new Map(actors.map(row => [row.id, row.employee_name]));
  const namedEvents = events.map(row => ({ ...row, actor_name: names.get(row.actor_id) || "Former team member" }));
  const byItem = new Map();
  for (const event of namedEvents) {
    if (!byItem.has(event.followup_id)) byItem.set(event.followup_id, []);
    byItem.get(event.followup_id).push(event);
  }
  return { data: items.map(row => ({ ...row, created_by_name: names.get(row.created_by) || "Former team member",
    completed_by_name: row.completed_by ? names.get(row.completed_by) || "Former team member" : null,
    events: byItem.get(row.id) || [] })) };
}

async function createCreatorWorkFollowup(db, workId, value, actorId) {
  creatorId(workId); creatorId(actorId);
  const input = objectInput(value, "Follow-up");
  const kind = text(input.item_kind, "Follow-up type", 20, true).toLowerCase();
  if (!["remark", "scheduled"].includes(kind)) throw new CreatorError("Follow-up type must be remark or scheduled");
  const remark = text(input.remark, "Remark", 5000);
  const dueDate = dateOnly(input.next_due_date, "Next follow-up date");
  const result = await db.rpc("create_creator_work_followup", { p_creator_work_id: workId, p_item_kind: kind,
    p_remark: remark, p_contact: text(input.contact, "Contact", 120), p_channel: text(input.channel, "Channel", 60),
    p_due_date: dueDate, p_actor_id: actorId });
  creatorFollowupRpcError(result.error);
  return result.data;
}

async function transitionCreatorWorkFollowup(db, workId, followupId, value, actorId) {
  creatorId(workId); creatorId(followupId); creatorId(actorId);
  const input = objectInput(value, "Follow-up action");
  const action = text(input.action, "Action", 20, true).toLowerCase();
  if (!["edit", "reschedule", "complete", "reopen", "remove"].includes(action)) throw new CreatorError("Invalid follow-up action");
  const payload = {};
  if (action === "edit") {
    for (const key of ["remark", "contact", "channel"]) if (Object.hasOwn(input, key)) {
      payload[key] = text(input[key], key, key === "remark" ? 5000 : 120);
    }
  }
  if (action === "reschedule") payload.next_due_date = dateOnly(input.next_due_date, "Next follow-up date", true);
  const result = await db.rpc("transition_creator_work_followup", { p_creator_work_id: workId, p_followup_id: followupId, p_action: action, p_payload: payload, p_actor_id: actorId });
  creatorFollowupRpcError(result.error);
  return result.data;
}

async function archiveCreatorProfile(db, profileId, actorId, reason = null) {
  creatorId(profileId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Archiving employee identity is required", 403);
  const result = await db.rpc("archive_creator_profile", {
    p_creator_profile_id: profileId, p_actor_id: actor, p_reason: text(reason, "Archive reason", 1000)
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator profile not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Active employee required", 403);
  if (["23514", "22023"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Creator profile cannot be archived", 409);
  return checkDb(result, "archiveCreatorProfile").data;
}

async function archiveCreatorWork(db, workId, actorId, reason = null) {
  creatorId(workId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Archiving employee identity is required", 403);
  const result = await db.rpc("archive_creator_work", {
    p_creator_work_id: workId, p_actor_id: actor, p_reason: text(reason, "Archive reason", 1000)
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator work not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Active employee required", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Creator work cannot be archived", 409);
  return checkDb(result, "archiveCreatorWork").data;
}

async function transitionCreatorWorkHold(db, workId, action, actorId) {
  creatorId(workId);
  const actor = actorId ? creatorId(actorId) : null;
  if (!actor) throw new CreatorError("Assigned handler identity is required", 403);
  const normalizedAction = text(action, "Hold action", 20, true)?.toLowerCase();
  if (!["hold", "release"].includes(normalizedAction)) throw new CreatorError("Choose hold or release");
  const result = await db.rpc("transition_creator_work_hold", {
    p_creator_work_id: workId, p_action: normalizedAction, p_actor_id: actor
  });
  if (result.error?.code === "P0002") throw new CreatorError(result.error.message || "Creator work not found", 404);
  if (result.error?.code === "42501") throw new CreatorError(result.error.message || "Only the current assigned handler may change this work hold", 403);
  if (["23514", "22023", "40001"].includes(result.error?.code)) throw new CreatorError(result.error.message || "Work hold could not be changed", 409);
  return checkDb(result, "transitionCreatorWorkHold").data;
}



async function getCreatorMetrics(db) {
  const result = checkDb(await db.rpc("get_creator_metrics"), "metrics");
  return result.data;
}

async function updateCreatorMetrics(db, id, value) {
  const profileId = creatorId(id);
  const input = objectInput(value, "Creator metrics");
  const patch = {};
  if (Object.hasOwn(input, "ads_running_currently")) {
    const ads = runningAds(input.ads_running_currently, true);
    patch.ads_running_currently = Number(ads);
  }
  if (!Object.keys(patch).length) throw new CreatorError("No Creator metrics fields were provided");
  const result = checkDb(await db.from("creator_profiles").update(patch)
    .eq("id", profileId).is("merged_into_creator_profile_id", null)
    .select("id, ads_running_currently").maybeSingle(), "metrics");
  if (!result.data) throw new CreatorError("Creator profile not found", 404);
  return result.data;
}

function normalizeAcceptedDetails(value) {
  const input = objectInput(value, "Accepted creator details");
  const activeAdLink = text(input.active_ad_link, "Active ad link", 500);
  if (activeAdLink) {
    let parsed;
    try { parsed = new URL(activeAdLink); } catch { throw new CreatorError("Active ad link must be a valid URL"); }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new CreatorError("Active ad link must use HTTP or HTTPS");
    }
  }
  return {
    active_ad_link: activeAdLink,
    active_domain: text(input.active_domain, "Domain", 160),
    active_language: text(input.active_language, "Language", 120),
    active_time: text(input.active_time, "Active time", 120)
  };
}

async function acceptedDetailsAvailable() {
  // Accepted-deal metadata is retained only in immutable historical snapshots.
  // Do not query the legacy source table or advertise its retired write path.
  return false;
}

module.exports = { CreatorError, normalizeInstagramUsername, normalizeProfile, normalizeApproach, normalizeApproachCommunicationFiles, normalizeAcceptedDetails, createCreatorProfile, updateCreatorProfile, updateCreatorProfileRelationshipStatus, mergeCreatorProfiles, archiveCreatorProfile, listCreatorProfiles, getCreatorProfile, getCreatorProfileSpend, createCreatorWork, createCreatorBrief, assignCreatorToWork, reassignCreatorWork, listCreatorWorks, listCreatorWorkDirectory, listCreatorWorkDirectoryPage, listCreatorFounderDecisionQueue, listCreatorApprovalRequests, decideCreatorApprovalRequest, submitCreatorOffer, listCreatorOffers, getCreatorWorkPendingPriceApproval, listCreatorPayables, createCreatorPayable, listCreatorRightsPurchases, createCreatorRightsPurchase, submitCreatorRightsPurchase, submitCreatorPayable, discardCreatorPayable, addCreatorPayableInvoiceFiles, getCreatorPayableInvoicePath, deleteCreatorPayableInvoice, decideCreatorPayable, markCreatorPayablePaid, decideCreatorWork, respondToCreatorWorkOffer, getCreatorWork, getCreatorWorkApproach, saveCreatorWorkApproach, getCreatorWorkApproachCommunicationFilePath, getCreatorWorkExecution, saveCreatorWorkExecutionDraft, ensureCreatorWorkExecutionForContractUpload, saveCreatorWorkExecutionFollowup, addCreatorWorkExecutionContractFiles, getCreatorWorkExecutionContractPath, listCreatorWorkHistoricalDocuments, addCreatorWorkHistoricalDocuments, getCreatorWorkHistoricalDocumentPath, confirmCreatorWorkExecution, listCreatorWorkFollowups, createCreatorWorkFollowup, transitionCreatorWorkFollowup, listCreatorProfileFollowups, listCreators, listDispatchProducts, getCreator, findCreatorByInstagramUsername, getCreatorHistory, getCreatorMetrics, updateCreatorMetrics, acceptedDetailsAvailable,  };
module.exports.markCreatorWorkUpdatesSeen = markCreatorWorkUpdatesSeen;
module.exports.countCreatorPendingApprovals = countCreatorPendingApprovals;
module.exports.creatorWorkStatus = creatorWorkStatus;
module.exports.creatorWorkIsClosed = creatorWorkIsClosed;
module.exports.transitionCreatorWorkHold = transitionCreatorWorkHold;
module.exports.assertCreatorPayableInvoiceDraft = assertCreatorPayableInvoiceDraft;
module.exports.getCreatorWorkPaymentSummary = getCreatorWorkPaymentSummary;
module.exports.getCreatorWorkAudit = getCreatorWorkAudit;
module.exports.resolveCreatorWorkUpdateState = resolveCreatorWorkUpdateState;
module.exports.normalizeWorkApproach = normalizeWorkApproach;
module.exports.archiveCreatorWork = archiveCreatorWork;
