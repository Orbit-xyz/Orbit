import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assignableRoles, canManageRole, mapApiMember, organizationSlug, ROLE_PERMISSIONS } from '../src/lib/team-roles.ts';

test('canManageRole mirrors the backend rule: only strictly lower roles', () => {
  assert.equal(canManageRole('owner', 'admin'), true);
  assert.equal(canManageRole('owner', 'viewer'), true);
  assert.equal(canManageRole('admin', 'developer'), true);
  assert.equal(canManageRole('admin', 'admin'), false);
  assert.equal(canManageRole('admin', 'owner'), false);
  assert.equal(canManageRole('owner', 'owner'), false);
  assert.equal(canManageRole('viewer', 'viewer'), false);
});

test('assignableRoles never offers owner or a peer role', () => {
  assert.deepEqual(assignableRoles('owner'), ['admin', 'developer', 'viewer']);
  assert.deepEqual(assignableRoles('admin'), ['developer', 'viewer']);
  assert.deepEqual(assignableRoles('developer'), ['viewer']);
  assert.deepEqual(assignableRoles('viewer'), []);
});

test('mapApiMember uses the backend role and a local label for the name', () => {
  const api = { id: 'm1', organization_id: 'o1', wallet_address: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567', role: 'developer', created_at: '2026-12-01T00:00:00Z' };
  const member = mapApiMember(api, 'Ada');
  assert.deepEqual(member, { id: 'm1', name: 'Ada', walletAddress: api.wallet_address, role: 'developer', joinedAt: api.created_at });
  assert.deepEqual(ROLE_PERMISSIONS[member.role], ['view', 'manageKeys']);
});

test('mapApiMember falls back to a short wallet name and the least privileged role', () => {
  const api = { id: 'm2', organization_id: 'o1', wallet_address: 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567', role: 'superuser', created_at: '2026-12-01T00:00:00Z' };
  const member = mapApiMember(api);
  assert.equal(member.role, 'viewer');
  assert.equal(member.name, 'GABCDE…234567');
});

test('organizationSlug matches the backend slug pattern', () => {
  const pattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  for (const [name, id] of [['Acme Labs, Inc.', 'a1b2c3d4-e5f6'], ['   ', 'xyz'], ['Café Ünïcode!!', 'ID_99'], ['x'.repeat(200), 'abc'], ['--a--', '']]) {
    const slug = organizationSlug(name, id);
    assert.match(slug, pattern, `${name} -> ${slug}`);
    assert.ok(slug.length <= 80);
  }
  assert.equal(organizationSlug('Acme Labs', 'a1b2c3d4-e5f6'), 'acme-labs-a1b2c3d4');
});
