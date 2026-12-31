#!/usr/bin/env node
"use strict";

// Validate the private historical Creator CSVs and prepare one atomic,
// preflight-guarded reset/import SQL file. This utility never connects to the
// database and never deletes Storage objects.
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const csv = require("csv-parser");

const ROOT = path.resolve(__dirname, "../..");
const INPUT_DIR = path.join(ROOT, "private-imports", "creator-history");
const CREATOR_CSV = path.join(INPUT_DIR, "creators.csv");
const WORK_CSV = path.join(INPUT_DIR, "works.csv");
const OUTPUT_SQL = path.join(INPUT_DIR, "creator-history-reset-import.sql");
const EXPECTED_HANDLER = "Anjali Dash";

const CREATOR_HEADERS = [
  "instagram_username", "creator_name", "location", "creator_phone", "creator_email",
  "content_categories", "content_language", "followers_count", "creator_team"
];
const WORK_HEADERS = [
  "PROFILE URL", "instagram_username", "work_name", "work_date", "handler", "collaboration_type",
  "work_status", "creator_quoted_amount", "final_amount", "videos", "photos", "stories",
  "ad_rights_1_months", "ad_rights_1_monthly_rate", "ad_rights_2_months", "ad_rights_2_monthly_rate",
  "ad_rights_3_months", "ad_rights_3_monthly_rate", "execution_date", "execution_links", "products",
  "product_cost", "delivery_cost", "total_paid_amount", "payment_status", "paid_date"
];

// Live preflight snapshot, refreshed before applying the generated SQL.
const EXPECTED_OLD_COUNTS = {
  creator_profiles: 148,
  creator_accounts: 148,
  creator_works: 202,
  influencers: 203,
  influencer_followups: 1
};

const RESET_TABLES = [
  "creator_accepted_deal_reconciliations",
  "creator_accepted_deals",
  "creator_accounts",
  "creator_approval_decisions",
  "creator_approval_requests",
  "creator_content_publications",
  "creator_content_unit_events",
  "creator_document_blobs",
  "creator_document_path_aliases",
  "creator_legacy_data_lineage",
  "creator_legacy_document_copies",
  "creator_legacy_document_copy_aliases",
  "creator_legacy_followup_history",
  "creator_legacy_payment_history",
  "creator_legacy_source_history",
  "creator_negotiation_round_history",
  "creator_offers",
  "creator_payable_invoice_files",
  "creator_payables",
  "creator_payments",
  "creator_profile_events",
  "creator_profile_merge_audit",
  "creator_profiles",
  "creator_rights_purchases",
  "creator_work_approaches",
  "creator_work_assignment_history",
  "creator_work_content_units",
  "creator_work_events",
  "creator_work_execution_contract_files",
  "creator_work_execution_contract_updates",
  "creator_work_execution_followups",
  "creator_work_executions",
  "creator_work_followup_events",
  "creator_work_followups",
  "creator_work_historical_documents",
  "creator_work_update_notifications",
  "creator_works",
  "influencer_followups",
  "influencers"
];

function clean(value) { return String(value ?? "").trim(); }

function readCsv(file) {
  return new Promise((resolve, reject) => {
    const rows = [];
    fs.createReadStream(file)
      .pipe(csv({ mapHeaders: ({ header }) => header.replace(/^\uFEFF/, "").trim(), strict: true }))
      .on("data", row => rows.push(row))
      .on("error", reject)
      .on("end", () => resolve(rows));
  });
}

function assertHeaders(rows, expected, label) {
  if (!rows.length) throw new Error(`${label} is empty or has no header row.`);
  const actual = Object.keys(rows[0]);
  if (actual.length !== expected.length || expected.some((header, index) => actual[index] !== header)) {
    throw new Error(`${label} headers do not match the agreed import structure.`);
  }
}

function normalizeHandle(value, label) {
  const handle = clean(value).replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(handle)) throw new Error(`${label} contains an invalid Instagram username.`);
  return handle;
}

function handleFromProfileUrl(value, label) {
  const raw = clean(value);
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error(`${label} is not a valid profile URL.`); }
  if (!/^https?:$/.test(parsed.protocol) || !["instagram.com", "www.instagram.com"].includes(parsed.hostname.toLowerCase())) {
    throw new Error(`${label} must be an Instagram profile URL.`);
  }
  const segment = parsed.pathname.split("/").filter(Boolean)[0] || "";
  return normalizeHandle(segment, label);
}

function dateIso(value, label) {
  const raw = clean(value);
  if (!raw) return null;
  let match = raw.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (!match) match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) throw new Error(`${label} must use DD-MM-YYYY or YYYY-MM-DD.`);
  const parts = raw.includes("-") && raw.slice(0, 4).match(/^\d{4}$/)
    ? [Number(match[1]), Number(match[2]), Number(match[3])]
    : [Number(match[3]), Number(match[2]), Number(match[1])];
  const [year, month, day] = parts;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error(`${label} is not a valid calendar date.`);
  }
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

function numberValue(value, label, { integer = false, allowZero = true } = {}) {
  const raw = clean(value);
  if (!raw) return null;
  const normalized = raw.replace(/[₹,\s]/g, "");
  if (!/^(?:\d+)(?:\.\d+)?$/.test(normalized)) throw new Error(`${label} must be a non-negative number.`);
  const number = Number(normalized);
  if (!Number.isFinite(number) || number > 1_000_000_000_000 || (integer && !Number.isSafeInteger(number)) || (!allowZero && number === 0)) {
    throw new Error(`${label} is outside the supported range.`);
  }
  return number;
}

function rightsSlots(row, rowNumber) {
  const slots = [];
  for (let slot = 1; slot <= 3; slot += 1) {
    const months = numberValue(row[`ad_rights_${slot}_months`], `Works row ${rowNumber} AD Rights ${slot} months`, { integer: true, allowZero: false });
    const rate = numberValue(row[`ad_rights_${slot}_monthly_rate`], `Works row ${rowNumber} AD Rights ${slot} monthly rate`, { allowZero: false });
    if ((months === null) !== (rate === null)) throw new Error(`Works row ${rowNumber} AD Rights slot ${slot} needs both months and monthly rate.`);
    if (months !== null) slots.push({ slot, months, monthly_rate: rate });
  }
  return slots;
}

function parseCreator(row, index) {
  const rowNumber = index + 2;
  const instagramUsername = normalizeHandle(row.instagram_username, `Creators row ${rowNumber}`);
  const creatorTeam = clean(row.creator_team).toUpperCase() || "SOCIAL";
  if (!["SOCIAL", "MARKETING"].includes(creatorTeam)) throw new Error(`Creators row ${rowNumber} has an unsupported creator team.`);
  const categories = clean(row.content_categories).split(",").map(item => item.trim()).filter(Boolean);
  if (categories.length > 20 || categories.some(item => item.length > 80)) throw new Error(`Creators row ${rowNumber} has too many or too-long categories.`);
  const followerText = clean(row.followers_count);
  const followersCount = followerText ? numberValue(followerText, `Creators row ${rowNumber} followers`, { integer: true }) : null;
  return {
    source_csv_line: rowNumber,
    instagram_username: instagramUsername,
    creator_name: clean(row.creator_name) || null,
    location: clean(row.location) || null,
    creator_phone: clean(row.creator_phone) || null,
    creator_email: clean(row.creator_email) || null,
    content_categories_json: categories,
    content_language: clean(row.content_language) || null,
    followers_count: followersCount,
    creator_team: creatorTeam
  };
}

function parseWork(row, index, creatorHandles) {
  const rowNumber = index + 2;
  const instagramUsername = normalizeHandle(row.instagram_username, `Works row ${rowNumber}`);
  if (!creatorHandles.has(instagramUsername)) throw new Error(`Works row ${rowNumber} does not match a creator username.`);
  const urlHandle = handleFromProfileUrl(row["PROFILE URL"], `Works row ${rowNumber} profile URL`);
  if (urlHandle !== instagramUsername) throw new Error(`Works row ${rowNumber} profile URL and username do not match.`);
  const workName = clean(row.work_name);
  if (!workName || workName.length > 200) throw new Error(`Works row ${rowNumber} needs a work name of 200 characters or fewer.`);
  const handler = clean(row.handler);
  if (handler.toLowerCase() !== EXPECTED_HANDLER.toLowerCase()) throw new Error(`Works row ${rowNumber} handler must be ${EXPECTED_HANDLER}.`);
  if (clean(row.work_status).toLowerCase() !== "completed") throw new Error(`Works row ${rowNumber} is not marked Completed.`);
  if (clean(row.payment_status).toLowerCase() !== "paid") throw new Error(`Works row ${rowNumber} is not marked Paid.`);
  const executionLinksRaw = clean(row.execution_links);
  const executionLinkParts = executionLinksRaw ? executionLinksRaw.split("|").map(item => item.trim()).filter(Boolean) : [];
  const executionLinks = executionLinkParts.filter(link => {
    try { const parsed = new URL(link); return ["http:", "https:"].includes(parsed.protocol); } catch { return false; }
  });
  return {
    source_csv_line: rowNumber,
    source_profile_url: clean(row["PROFILE URL"]),
    instagram_username: instagramUsername,
    work_name: workName,
    work_date: dateIso(row.work_date, `Works row ${rowNumber} work date`),
    handler,
    collaboration_type: clean(row.collaboration_type) || null,
    creator_quoted_amount: numberValue(row.creator_quoted_amount, `Works row ${rowNumber} creator quote`),
    final_amount: numberValue(row.final_amount, `Works row ${rowNumber} final amount`),
    videos: numberValue(row.videos, `Works row ${rowNumber} videos`, { integer: true }),
    photos: numberValue(row.photos, `Works row ${rowNumber} photos`, { integer: true }),
    stories: numberValue(row.stories, `Works row ${rowNumber} stories`, { integer: true }),
    rights_slots: rightsSlots(row, rowNumber),
    execution_date: dateIso(row.execution_date, `Works row ${rowNumber} execution date`),
    execution_links_raw: executionLinksRaw || null,
    execution_links: executionLinks,
    products: clean(row.products) || null,
    product_cost: numberValue(row.product_cost, `Works row ${rowNumber} product cost`),
    delivery_cost: numberValue(row.delivery_cost, `Works row ${rowNumber} delivery cost`),
    total_paid_amount: numberValue(row.total_paid_amount, `Works row ${rowNumber} paid amount`),
    payment_status: "Paid",
    paid_date: dateIso(row.paid_date, `Works row ${rowNumber} paid date`)
  };
}

function dollarQuote(value, name) {
  let tag = `$${name}$`;
  let suffix = 0;
  while (value.includes(tag)) tag = `$${name}_${++suffix}$`;
  return `${tag}${value}${tag}`;
}

function buildSql(creators, works, batchId) {
  const rightsCount = works.reduce((sum, work) => sum + work.rights_slots.length, 0);
  const workedHandles = new Set(works.map(work => work.instagram_username));
  const usedCreatorCount = creators.filter(creator => workedHandles.has(creator.instagram_username)).length;
  const untouchedCreatorCount = creators.length - usedCreatorCount;
  const creatorJson = dollarQuote(JSON.stringify(creators), "creator_profiles_json");
  const workJson = dollarQuote(JSON.stringify(works), "creator_works_json");
  const tablesSql = RESET_TABLES.map(table => `public.${table}`).join(",\n    ");
  return `-- Generated from the private Creator history CSVs.
-- Atomic database reset and import. Storage objects are handled separately via the Storage API.
DO $creator_historical_import$
DECLARE
  v_creators jsonb := ${creatorJson}::jsonb;
  v_works jsonb := ${workJson}::jsonb;
  v_batch_id text := '${batchId}';
  v_handler_id uuid;
  v_handler_count integer;
  v_creator_count integer := ${creators.length};
  v_work_count integer := ${works.length};
  v_rights_count integer := ${rightsCount};
  v_worked_creator_count integer := ${usedCreatorCount};
  v_unworked_creator_count integer := ${untouchedCreatorCount};
  v_count integer;
BEGIN
  -- Refuse to run until the reviewed single-account/profile cleanup is live.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND (
      (table_name = 'creator_profiles' AND column_name IN ('manager_contact_number', 'manager_email', 'audience_location', 'city'))
      OR (table_name = 'influencers' AND column_name IN ('manager_contact_number', 'manager_email', 'audience_location', 'city'))
      OR (table_name = 'creator_accounts' AND column_name = 'is_primary')
    )
  ) THEN
    RAISE EXCEPTION 'Creator historical import stopped: apply the reviewed single-account/profile cleanup before cutover';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='creator_work_historical_documents') THEN
    RAISE EXCEPTION 'Creator historical import stopped: historical file-only storage is not available';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='creator_profiles' AND column_name='followers_count' AND is_nullable='YES'
  ) THEN
    RAISE EXCEPTION 'Creator historical import stopped: unknown follower counts must remain nullable';
  END IF;

  -- Stop if live Creator data changed after the reviewed preflight snapshot.
  IF (SELECT count(*) FROM public.creator_profiles) <> ${EXPECTED_OLD_COUNTS.creator_profiles}
     OR (SELECT count(*) FROM public.creator_accounts) <> ${EXPECTED_OLD_COUNTS.creator_accounts}
     OR (SELECT count(*) FROM public.creator_works) <> ${EXPECTED_OLD_COUNTS.creator_works}
     OR (SELECT count(*) FROM public.influencers) <> ${EXPECTED_OLD_COUNTS.influencers}
     OR (SELECT count(*) FROM public.influencer_followups) <> ${EXPECTED_OLD_COUNTS.influencer_followups} THEN
    RAISE EXCEPTION 'Creator historical import stopped: live source counts changed; refresh preflight and regenerate the import file';
  END IF;
  IF EXISTS (SELECT 1 FROM public.creator_works WHERE NOT is_historical) THEN
    RAISE EXCEPTION 'Creator historical import stopped: an operational work is present; refresh preflight before reset';
  END IF;
  SELECT count(*), (array_agg(id ORDER BY id))[1] INTO v_handler_count, v_handler_id
  FROM public.employee_users
  WHERE is_active AND lower(btrim(employee_name)) = lower('${EXPECTED_HANDLER}');
  IF v_handler_count <> 1 OR v_handler_id IS NULL THEN
    RAISE EXCEPTION 'Creator historical import stopped: active handler Anjali Dash did not resolve uniquely';
  END IF;

  -- These two legacy tables are protected against normal writes. Temporarily
  -- suspend only their truncate guards inside this atomic, count-guarded import.
  EXECUTE 'ALTER TABLE public.influencers DISABLE TRIGGER zz_creator_legacy_truncate_guard';
  EXECUTE 'ALTER TABLE public.influencer_followups DISABLE TRIGGER zz_creator_legacy_truncate_guard';
  TRUNCATE TABLE
    ${tablesSql}
  RESTART IDENTITY CASCADE;
  EXECUTE 'ALTER TABLE public.influencers ENABLE TRIGGER zz_creator_legacy_truncate_guard';
  EXECUTE 'ALTER TABLE public.influencer_followups ENABLE TRIGGER zz_creator_legacy_truncate_guard';

  INSERT INTO public.creator_profiles (
    name, instagram_profile_url, instagram_username, contact_number, email, content_categories,
    content_language, assigned_team_member_id, followers_count, previously_worked,
    ads_running_currently, creator_team, relationship_status, location, last_work_number
  )
  SELECT
    source.creator_name,
    'https://www.instagram.com/' || source.instagram_username || '/',
    source.instagram_username,
    source.creator_phone,
    source.creator_email,
    ARRAY(SELECT category FROM jsonb_array_elements_text(source.content_categories_json) AS item(category)),
    source.content_language,
    v_handler_id,
    source.followers_count,
    false,
    NULL,
    source.creator_team,
    'not_worked_yet',
    source.location,
    0
  FROM jsonb_to_recordset(v_creators) AS source(
    source_csv_line integer, instagram_username text, creator_name text, location text,
    creator_phone text, creator_email text, content_categories_json jsonb,
    content_language text, followers_count bigint, creator_team text
  );

  INSERT INTO public.creator_works (
    creator_profile_id, creator_account_id, title, work_status, creator_settlement_status,
    assigned_team_member_id, creator_team, is_historical, work_number, work_data
  )
  SELECT
    profile.id,
    account.id,
    source.work_name,
    'payment_complete',
    'fully_paid',
    v_handler_id,
    CASE profile.creator_team WHEN 'MARKETING' THEN 'PERFORMANCE' ELSE 'SOCIAL' END,
    true,
    source.work_number,
    jsonb_build_object(
      'historical_import', true,
      'historical_import_batch_id', v_batch_id,
      'source_csv_line', source.source_csv_line,
      'source_profile_url', source.source_profile_url,
      'work_date', source.work_date,
      'collaboration_type', source.collaboration_type,
      'creator_quoted_amount', source.creator_quoted_amount,
      'final_amount', source.final_amount,
      'videos', source.videos,
      'photos', source.photos,
      'stories', source.stories,
      'post_work_ad_rights_slots', source.rights_slots,
      'execution_date', source.execution_date,
      'execution_links_raw', source.execution_links_raw,
      'execution_links', source.execution_links,
      'products', source.products,
      'product_cost', source.product_cost,
      'delivery_cost', source.delivery_cost,
      'total_paid_amount', source.total_paid_amount,
      'payment_status', source.payment_status,
      'paid_date', source.paid_date
    )
  FROM (
    SELECT input.*,
      row_number() OVER (PARTITION BY input.instagram_username ORDER BY input.source_csv_line)::integer AS work_number
    FROM jsonb_to_recordset(v_works) AS input(
      source_csv_line integer, source_profile_url text, instagram_username text, work_name text,
      work_date date, handler text, collaboration_type text, creator_quoted_amount numeric,
      final_amount numeric, videos integer, photos integer, stories integer, rights_slots jsonb,
      execution_date date, execution_links_raw text, execution_links jsonb, products text,
      product_cost numeric, delivery_cost numeric, total_paid_amount numeric,
      payment_status text, paid_date date
    )
  ) AS source
  JOIN public.creator_profiles profile ON profile.instagram_username = source.instagram_username
  JOIN public.creator_accounts account
    ON account.creator_profile_id = profile.id
   AND lower(btrim(account.instagram_username)) = lower(btrim(profile.instagram_username))
   AND account.released_at IS NULL;

  UPDATE public.creator_profiles profile
  SET last_work_number = summary.last_work_number
  FROM (
    SELECT creator_profile_id, max(work_number) AS last_work_number
    FROM public.creator_works
    GROUP BY creator_profile_id
  ) summary
  WHERE profile.id = summary.creator_profile_id;

  -- Relationship status is derived only from this imported work set.
  UPDATE public.creator_profiles profile
  SET previously_worked = EXISTS (
        SELECT 1 FROM public.creator_works work WHERE work.creator_profile_id = profile.id
      ),
      relationship_status = CASE WHEN EXISTS (
        SELECT 1 FROM public.creator_works work WHERE work.creator_profile_id = profile.id
      ) THEN 'previously_worked' ELSE 'not_worked_yet' END;

  INSERT INTO public.creator_work_assignment_history (
    creator_work_id, assigned_team_member_id, assigned_by, assigned_at
  )
  SELECT id, v_handler_id, NULL, now()
  FROM public.creator_works
  WHERE is_historical;

  INSERT INTO public.creator_work_executions (
    creator_work_id, state, revision, no_product, execution_link, execution_date,
    products, dispatch_snapshot, created_by, confirmed_by
  )
  SELECT work.id, 'confirmed', 0, false,
    work.work_data->'execution_links'->>0,
    nullif(work.work_data->>'execution_date', '')::date,
    '[]'::jsonb,
    jsonb_build_object(
      'source', 'historical_csv_import',
      'source_csv_line', work.work_data->>'source_csv_line',
      'no_product', false,
      'products', '[]'::jsonb,
      'address', NULL,
      'courier', NULL,
      'awb', NULL,
      'dispatch_date', NULL,
      'execution_link', work.work_data->'execution_links'->>0,
      'execution_date', work.work_data->>'execution_date'
    ),
    NULL, NULL
  FROM public.creator_works work
  WHERE work.is_historical;

  INSERT INTO public.creator_rights_purchases (
    creator_work_id, purchase_kind, monthly_rate, whole_months,
    source_kind, source_record_id, source_snapshot, report_included, status, created_by
  )
  SELECT
    work.id,
    'ADDITIONAL',
    (right_slot.value->>'monthly_rate')::numeric,
    (right_slot.value->>'months')::integer,
    'legacy_import',
    'historical-csv:' || v_batch_id || ':row:' || (work.work_data->>'source_csv_line') || ':rights:' || (right_slot.value->>'slot'),
    jsonb_build_object(
      'source', 'creator_history_csv',
      'batch_id', v_batch_id,
      'source_csv_line', work.work_data->>'source_csv_line',
      'slot', (right_slot.value->>'slot')::integer,
      'approval_basis', 'owner_confirmed_approved_historical_post_work_rights',
      'payment_history_recorded', false
    ),
    false,
    'approved',
    NULL
  FROM public.creator_works work
  CROSS JOIN LATERAL jsonb_array_elements(work.work_data->'post_work_ad_rights_slots') AS right_slot(value)
  WHERE work.is_historical;

  IF (SELECT count(*) FROM public.creator_profiles) <> v_creator_count
     OR (SELECT count(*) FROM public.creator_accounts WHERE released_at IS NULL) <> v_creator_count THEN
    RAISE EXCEPTION 'Creator historical import stopped: Creator profiles/accounts count does not match the CSV';
  END IF;
  IF (SELECT count(*) FROM public.creator_works) <> v_work_count
     OR (SELECT count(*) FROM public.creator_works WHERE work_status <> 'payment_complete' OR NOT is_historical OR creator_settlement_status <> 'fully_paid') <> 0 THEN
    RAISE EXCEPTION 'Creator historical import stopped: work count/status does not match the CSV';
  END IF;
  SELECT count(*) INTO v_count FROM public.creator_rights_purchases
  WHERE source_kind='legacy_import' AND status='approved' AND purchase_kind='ADDITIONAL';
  IF v_count <> v_rights_count OR (SELECT count(*) FROM public.creator_rights_purchases) <> v_rights_count THEN
    RAISE EXCEPTION 'Creator historical import stopped: approved post-work AD Rights count does not match the CSV';
  END IF;
  IF (SELECT count(*) FROM public.creator_work_assignment_history WHERE ended_at IS NULL) <> v_work_count
     OR (SELECT count(*) FROM public.creator_work_executions WHERE state='confirmed') <> v_work_count THEN
    RAISE EXCEPTION 'Creator historical import stopped: historical handler or Execution baseline count does not match the CSV';
  END IF;
  IF (SELECT count(*) FROM public.creator_approval_requests) <> 0
     OR (SELECT count(*) FROM public.creator_approval_decisions) <> 0
     OR (SELECT count(*) FROM public.creator_offers) <> 0
     OR (SELECT count(*) FROM public.creator_accepted_deals) <> 0
     OR (SELECT count(*) FROM public.creator_payables) <> 0
     OR (SELECT count(*) FROM public.creator_payments) <> 0
     OR (SELECT count(*) FROM public.creator_work_followups) <> 0
     OR (SELECT count(*) FROM public.creator_work_update_notifications) <> 0 THEN
    RAISE EXCEPTION 'Creator historical import stopped: an approval, negotiation, payment, follow-up or notification row was created';
  END IF;
  IF (SELECT count(*) FROM public.creator_profiles WHERE relationship_status='previously_worked') <> v_worked_creator_count
     OR (SELECT count(*) FROM public.creator_profiles WHERE relationship_status='not_worked_yet') <> v_unworked_creator_count THEN
    RAISE EXCEPTION 'Creator historical import stopped: profile relationship statuses did not derive from imported work';
  END IF;
END;
$creator_historical_import$;
`;
}

async function main() {
  const writeSql = process.argv.includes("--write-sql");
  const creatorsRaw = await fsp.readFile(CREATOR_CSV);
  const worksRaw = await fsp.readFile(WORK_CSV);
  const [creatorRows, workRows] = await Promise.all([readCsv(CREATOR_CSV), readCsv(WORK_CSV)]);
  assertHeaders(creatorRows, CREATOR_HEADERS, "creators.csv");
  assertHeaders(workRows, WORK_HEADERS, "works.csv");

  const creators = creatorRows.map(parseCreator);
  const creatorByHandle = new Map();
  for (const creator of creators) {
    if (creatorByHandle.has(creator.instagram_username)) throw new Error("creators.csv contains duplicate Instagram usernames.");
    creatorByHandle.set(creator.instagram_username, creator);
  }
  const works = workRows.map((row, index) => parseWork(row, index, new Set(creatorByHandle.keys())));
  const sourceLines = new Set(works.map(work => work.source_csv_line));
  if (sourceLines.size !== works.length) throw new Error("Works CSV source rows are not unique; refusing to collapse or reorder work records.");
  if (!sourceLines.has(121)) throw new Error("Works CSV source line 121 is missing; refusing to prepare this import.");

  const rightsCount = works.reduce((sum, work) => sum + work.rights_slots.length, 0);
  const noFollowerCount = creators.filter(creator => creator.followers_count === null).length;
  const amountKnownCount = works.filter(work => work.total_paid_amount !== null).length;
  const workedHandles = new Set(works.map(work => work.instagram_username));
  const invalidExecutionTextCount = works.filter(work => work.execution_links_raw && work.execution_links.length !== work.execution_links_raw.split("|").map(item => item.trim()).filter(Boolean).length).length;
  const inputHash = crypto.createHash("sha256").update(creatorsRaw).update("\0").update(worksRaw).digest("hex");
  const batchId = inputHash.slice(0, 20);
  const summary = {
    creators: creators.length,
    distinct_work_rows: works.length,
    source_line_121_preserved: true,
    creators_with_work: workedHandles.size,
    creators_without_work: creators.length - workedHandles.size,
    post_work_ad_rights_slots: rightsCount,
    creators_with_unknown_followers: noFollowerCount,
    works_with_known_paid_amount: amountKnownCount,
    rows_with_non_url_execution_text_preserved: invalidExecutionTextCount,
    csv_sha256: inputHash,
    batch_id: batchId,
    writes_to_database: false,
    deletes_storage_objects: false
  };
  if (writeSql) {
    const sql = buildSql(creators, works, batchId);
    await fsp.writeFile(OUTPUT_SQL, sql, { encoding: "utf8", flag: "w" });
    summary.sql_output = path.relative(ROOT, OUTPUT_SQL).replaceAll(path.sep, "/");
    summary.sql_bytes = Buffer.byteLength(sql, "utf8");
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });

module.exports = { normalizeHandle, handleFromProfileUrl, dateIso, numberValue, rightsSlots, parseCreator, parseWork };
