const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

process.env.SUPABASE_URL = 'http://127.0.0.1:1';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.JWT_SECRET = 'test-secret';
const id = '00000000-0000-4000-8000-000000000001';
const databaseCalls = [];
const storageCalls = [];
let role = 'NON_ADMIN';
const db = {
  async rpc(name) { databaseCalls.push({ kind: 'rpc', name }); return { data: null, error: null }; },
  from(table) { databaseCalls.push({ kind: 'from', table }); return { select() { return this; } }; },
  storage: { from(bucket) { return {
    async upload(path) { storageCalls.push({ kind: 'upload', bucket, path }); return {}; },
    async remove(paths) { storageCalls.push({ kind: 'remove', bucket, paths }); return {}; }
  }; } }
};
require('@supabase/supabase-js').createClient = () => db;
require('../services/authCore').loadEmployeeById = async () => ({
  id, employee_name: 'Staff', user_role: role, instagram_creator_access: true,
  instagram_creator_view_access: true, instagram_creator_edit_access: true,
  instagram_creator_approach_access: true, instagram_creator_negotiation_access: true,
  instagram_creator_execution_access: true, instagram_creator_payment_access: true,
  is_active: true
});
const app = require('../server');
const cookie = `glasafe_auth=${jwt.sign({ id }, process.env.JWT_SECRET)}`;

test('retired profile-scoped Creator workflow mutations fail closed without database or storage writes', async t => {
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };
  const paths = [
    '/approach', '/negotiation', '/execution', '/payment', '/ad-rights',
    '/ad-rights-approvals', '/accepted-details', '/quotation-status'
  ];
  databaseCalls.length = 0;
  storageCalls.length = 0;
  for (const path of paths) {
    const response = await fetch(`${base}/api/influencers/${id}${path}`, {
      method: path === '/ad-rights-approvals' ? 'POST' : 'PATCH',
      headers,
      body: JSON.stringify({})
    });
    assert.equal(response.status, 410, path);
    assert.match((await response.json()).error, /work|read-only|normalized/i, path);
  }
  assert.deepEqual(databaseCalls, []);
  assert.deepEqual(storageCalls, []);
});
