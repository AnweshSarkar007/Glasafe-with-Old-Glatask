const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const migration = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/082_creator_commercial_terms_and_scope_review.sql"), "utf8");
const missingTermsMigration = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/083_creator_scope_review_missing_terms.sql"), "utf8");
const priceOnlyScopeMigration = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/086_creator_price_only_scope_comparison.sql"), "utf8");
const priceOnlyScopeRollback = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/rollback/086_creator_price_only_scope_comparison.sql"), "utf8");
const structuredTeamResponse = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/087_creator_structured_team_response.sql"), "utf8");
const structuredTeamResponseRollback = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/rollback/087_creator_structured_team_response.sql"), "utf8");
const approachTermsMigration = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/084_creator_approach_opening_terms.sql"), "utf8");
const approachTermsRollback = fs.readFileSync(path.join(__dirname, "../sql/creator_v2/rollback/084_creator_approach_opening_terms.sql"), "utf8");

test("commercial terms migration admits MIXED while preserving historical pricing modes", () => {
  assert.match(migration, /check \(pricing_mode in \('ITEMIZED', 'PACKAGE', 'MIXED', 'UNKNOWN'\)\)/);
  assert.match(migration, /p_pricing_mode not in \('ITEMIZED', 'PACKAGE', 'MIXED'\)/);
  assert.match(migration, /p_terms_snapshot, '\{\}'::jsonb/);
});

test("a first Team offer with changed or unknown commercial scope cannot use the safe zone", () => {
  assert.match(priceOnlyScopeMigration, /proposed_terms is null or previous_terms is null/);
  assert.match(priceOnlyScopeMigration, /previous_terms is null\s+or \(\(proposed_terms - 'pricing' - 'total_amount' - 'ad_rights'\)/);
  assert.match(priceOnlyScopeMigration, /'months', proposed_terms->'ad_rights'->'months'/);
  assert.match(priceOnlyScopeMigration, /'pricing_mode', proposed_terms->'ad_rights'->'pricing_mode'/);
  assert.match(priceOnlyScopeMigration, /'coverage', proposed_terms->'ad_rights'->'coverage'/);
  assert.match(priceOnlyScopeMigration, /previous_terms->'ad_rights'->'months'/);
  assert.match(priceOnlyScopeMigration, /previous_terms->'ad_rights'->'pricing_mode'/);
  assert.match(priceOnlyScopeMigration, /previous_terms->'ad_rights'->'coverage'/);
  assert.match(priceOnlyScopeMigration, /and not scope_changed/);
  assert.match(priceOnlyScopeMigration, /case when scope_changed then 'commercial_scope_changed'/);
  assert.match(missingTermsMigration, /proposed_terms is null or previous_terms is null/);
  assert.match(priceOnlyScopeRollback, /\(proposed_terms - 'pricing'\) is distinct from \(previous_terms - 'pricing'\)/);
});

test("Founder requests retain the full versioned offer snapshot and existing safe-zone checks", () => {
  assert.match(migration, /'pricing_mode', saved_offer\.pricing_mode, 'terms', saved_offer\.terms_snapshot/);
  assert.match(migration, /opening_total <= 15000 and proposed_total < 15000/);
  assert.match(migration, /proposed_total \* 100 <= opening_total \* 30/);
  assert.match(migration, /revoke all on function public\.submit_creator_offer[\s\S]*?grant execute on function public\.submit_creator_offer[\s\S]*?to service_role/);
});

test("Approach submission carries versioned commercial terms into the immutable opening offer", () => {
  assert.match(approachTermsMigration, /commercial_terms := approach_row\.approach_payload->'commercial_terms'/);
  assert.match(approachTermsMigration, /'commercial_terms', commercial_terms/);
  assert.match(approachTermsMigration, /offer_pricing_mode := coalesce\(commercial_terms->'pricing'->>'mode', 'PACKAGE'\)/);
  assert.match(approachTermsMigration, /offer_terms, approach_row\.approach_payload->>'remarks'/);
  assert.match(approachTermsMigration, /if commercial_terms is not null then/);
  assert.match(approachTermsMigration, /reused_legacy_opening/);
  assert.match(approachTermsRollback, /'ITEMIZED',[\s\S]*?'approach_quote'/);
});

test("structured Team counters enrich the locked response transaction and keep service-only access", () => {
  assert.match(structuredTeamResponse, /result := public\.respond_to_creator_offer\(/);
  assert.match(structuredTeamResponse, /result := public\.respond_to_creator_offer\([\s\S]*?if p_commercial_terms is not null then/);
  assert.match(structuredTeamResponse, /p_commercial_terms->>'schema_version' <> '2'/);
  assert.match(structuredTeamResponse, /p_commercial_terms->'pricing'->>'mode' not in \('PACKAGE', 'ITEMIZED', 'MIXED'\)/);
  assert.match(structuredTeamResponse, /p_commercial_terms->'pricing'->>'content_total'[\s\S]*?is distinct from p_content_amount/);
  assert.match(structuredTeamResponse, /is distinct from \(p_content_amount \+ coalesce\(p_ad_rights_amount, 0\)\)/);
  assert.match(structuredTeamResponse, /update public\.creator_offers[\s\S]*?commercial_terms', p_commercial_terms/);
  assert.match(structuredTeamResponse, /update public\.creator_approval_requests[\s\S]*?commercial_terms', p_commercial_terms/);
  assert.match(structuredTeamResponse, /new_offer_id := nullif\(result->>'offer_id', ''\)::uuid/);
  assert.match(structuredTeamResponse, /request_id := nullif\(result->>'approval_request_id', ''\)::uuid/);
  assert.match(structuredTeamResponse, /revoke all on function public\.respond_to_creator_offer_v2[\s\S]*?grant execute on function public\.respond_to_creator_offer_v2[\s\S]*?to service_role/);
  assert.match(structuredTeamResponseRollback, /drop function if exists public\.respond_to_creator_offer_v2/);
});
