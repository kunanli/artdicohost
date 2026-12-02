import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { publishGameWhistle } from '../scripts/publish-gamewhistle.mjs';
import { createInitialContent } from '../src/config/content.mjs';
import { toPublicContent, validateContent } from '../shared/content-schema.mjs';

const api = 'https://api.artdico.host';
const site = 'https://artdico.host';
const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: 'kunanli/artdicohost', GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push', GITHUB_SHA: '1'.repeat(40), ARTDICO_ADMIN_USERNAME: 'synthetic-publisher',
  ARTDICO_ADMIN_PASSWORD: 'synthetic-publisher-only' };
const cookie = '__Secure-artdico_staff_session=' + Buffer.alloc(32, 1).toString('base64url');
const csrf = Buffer.alloc(32, 2).toString('base64url');
const draftPath = '/api/admin/content', publishPath = draftPath + '/publish';
const logoBytes = await readFile(new URL('../deploy/content/gamewhistle.png', import.meta.url));
const logoId = createHash('sha256').update(logoBytes).digest('hex') + '.png';
const uploadPath = '/api/admin/portraits';
const publicLogoPath = '/api/public/portraits/' + logoId;
const privateNote = '合成私有备注不进入发布结果';
const existingId = 'synthetic-gamewhistle-id';

function fixture(options = {}) {
  const calls = [];
  const organization = (id, name, changes = {}) => ({ id, name, logoId: '', website: '', participation: 'undecided',
    status: 'pending', publicConsent: false, internalNotes: '', ...changes });
  const content = createInitialContent();
  content.organizations = [organization('synthetic-first', '合成组织一'),
    organization('synthetic-private', '合成私有组织', { visibility: 'private', internalNotes: '既有记录' }),
    organization('synthetic-second', '合成组织二')];
  if (options.existing) content.organizations.splice(2, 0, organization(existingId, '遊戲哨子', options.existing));
  content.guests = [{ id: 'synthetic-guest', name: '合成嘉宾', company: '合成团队', ggjRole: '', portraitId: '',
    status: 'confirmed', publicConsent: true, internalNotes: '' }];
  const checked = validateContent(content);
  assert.equal(checked.valid, true, JSON.stringify(checked.errors));
  const attendance = { schemaVersion: 1, sourceRevision: 14, confirmedGuestIds: ['synthetic-guest'] };
  let published = { revision: 130, publishedAt: '2026-11-29T03:00:00.000Z',
    content: toPublicContent(checked.value, { guestAttendance: attendance }) };
  let draft = { revision: 131, content: structuredClone(checked.value) };
  draft.content.organizations[1].internalNotes = privateNote;
  options.changeDraft?.(draft.content);
  const initialDraft = structuredClone(draft);
  let uploaded = false;
  function json(value, status = 200, headers = {}) {
    return new Response(JSON.stringify(value), { status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
  }
  function image({ publicly = false } = {}) {
    const bytes = options.invalidLogoBytes ? Buffer.from('synthetic broken image') : logoBytes;
    return new Response(bytes, { headers: { 'content-type': 'image/png', 'content-length': String(bytes.length), 'cache-control': 'no-store',
      ...(publicly ? { 'access-control-allow-origin': site, 'access-control-allow-credentials': 'true', vary: 'Origin' } : {}) } });
  }
  const fetchFn = async (url, request) => {
    const target = new URL(url), headers = new Headers(request.headers);
    assert.equal(target.origin, api);
    assert.equal(target.search, '');
    assert.equal(target.hash, '');
    assert.equal(request.redirect, 'error');
    assert.equal(request.cache, 'no-store');
    assert.equal(request.credentials, 'omit');
    const operation = request.method + ' ' + target.pathname;
    const body = request.body ? JSON.parse(request.body) : null;
    calls.push(operation);
    if (target.pathname.startsWith('/api/admin/') && operation !== 'POST /api/admin/login') {
      assert.equal(headers.get('cookie'), cookie);
      if (request.method !== 'GET') {
        assert.equal(headers.get('origin'), api);
        assert.equal(headers.get('x-csrf-token'), csrf);
      }
    } else {
      assert.equal(headers.has('cookie'), false);
      assert.equal(headers.has('x-csrf-token'), false);
    }
    switch (operation) {
      case 'GET /api/public/content':
        assert.equal(headers.get('origin'), site);
        return json(published, 200, { 'access-control-allow-origin': site, vary: 'Origin' });
      case 'POST /api/admin/login':
        assert.equal(headers.get('origin'), api);
        assert.deepEqual(body, { username: env.ARTDICO_ADMIN_USERNAME, password: env.ARTDICO_ADMIN_PASSWORD });
        return json({ csrfToken: csrf, user: { roles: ['editor', 'publisher'] } }, 200,
          { 'set-cookie': cookie + '; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=3600' });
      case 'GET ' + draftPath:
        return json({ draft, published, attendancePreview: { status: 'ready', contentRevision: draft.revision, guestAttendance: attendance } });
      case 'GET ' + uploadPath + '/' + logoId:
        return uploaded ? image() : json({ error: { code: 'NOT_FOUND' } }, 404);
      case 'POST ' + uploadPath:
        assert.deepEqual(body, { contentType: 'image/png', dataBase64: logoBytes.toString('base64') });
        uploaded = true;
        if (options.loseUploadResponse) throw new Error(privateNote);
        return json({ portrait: { id: options.invalidLogoReceipt ? 'f'.repeat(64) + '.png' : logoId,
          contentType: 'image/png', bytes: logoBytes.length } }, 201);
      case 'PUT ' + draftPath:
        assert.equal(body.expectedRevision, draft.revision);
        {
          const targetId = options.existing ? existingId : 'organization-gamewhistle';
          assert.equal(body.content.organizations.find(row => row.id === targetId)?.logoId, logoId);
          assert.deepEqual(body.content.organizations.filter(row => row.id !== targetId), initialDraft.content.organizations.filter(row => row.id !== targetId));
        }
        draft = { revision: draft.revision + 1, content: body.content };
        if (options.loseSaveResponse) throw new Error(privateNote);
        return json({ draft });
      case 'POST ' + publishPath:
        assert.deepEqual(body, { expectedRevision: draft.revision, expectedContactsRevision: attendance.sourceRevision });
        published = { revision: draft.revision, publishedAt: '2026-12-01T04:00:00.000Z',
          content: toPublicContent(draft.content, { guestAttendance: attendance }) };
        if (options.losePublishResponse) throw new Error(privateNote);
        return json({ published });
      case 'GET ' + publicLogoPath:
        assert.ok(uploaded && published.content.organizations.some(row => row.logoUrl === publicLogoPath));
        assert.equal(headers.get('origin'), site);
        return image({ publicly: true });
      case 'POST /api/admin/logout': return json({ ok: true });
      default: assert.fail('Unexpected request ' + operation);
    }
  };
  const writes = () => calls.filter(operation => ['POST ' + uploadPath, 'PUT ' + draftPath, 'POST ' + publishPath].includes(operation));
  return { calls, fetchFn, writes, initialDraft, get draft() { return draft; }, get published() { return published; },
    run: () => publishGameWhistle({ env, fetchFn, logoBytes }) };
}

test('publishes only GameWhistle after verifying the logo and preserves ordering and unpublished private work', async () => {
  const f = fixture(), baseline = f.published;
  const result = await f.run();
  assert.deepEqual(result, { ok: true, status: 'published', revision: 132, organizationId: 'organization-gamewhistle', logoId,
    logoUploads: 1, draftWrites: 1, publishWrites: 1 });
  assert.deepEqual(f.writes(), ['POST ' + uploadPath, 'PUT ' + draftPath, 'POST ' + publishPath]);
  assert.ok(f.calls.includes('GET ' + publicLogoPath));
  assert.equal(f.calls.at(-1), 'POST /api/admin/logout');
  assert.deepEqual(f.draft.content.organizations.slice(0, -1), f.initialDraft.content.organizations);
  const { organizations, ...other } = f.published.content;
  const { organizations: previous, ...oldOther } = baseline.content;
  assert.deepEqual(other, oldOther);
  assert.deepEqual(organizations.slice(0, -1), previous);
  const organization = organizations.at(-1);
  assert.equal(organization.id, result.organizationId);
  assert.equal(organization.name, 'GameWhistle');
  assert.equal(organization.logoUrl, publicLogoPath);
  assert.doesNotMatch(JSON.stringify({ publication: f.published, result }), new RegExp(privateNote, 'u'));

  f.calls.length = 0;
  const repeated = await f.run();
  assert.deepEqual(repeated, { ...result, status: 'already_published', logoUploads: 0, draftWrites: 0, publishWrites: 0 });
  assert.deepEqual(f.writes(), []);
  assert.deepEqual(f.calls, ['GET /api/public/content', 'POST /api/admin/login', 'GET ' + draftPath, 'GET ' + publicLogoPath, 'POST /api/admin/logout']);
});

test('updates an existing Chinese alias in position and preserves its already public metadata', async () => {
  const f = fixture({ existing: { visibility: 'public', website: 'https://example.invalid/current', participation: 'attendee' } });
  const before = f.published.content.organizations;
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.organizationId, existingId);
  assert.deepEqual(f.published.content.organizations, before.map(row => row.id === existingId ? {
    ...row, name: 'GameWhistle', logoId, logoUrl: publicLogoPath,
  } : row));
});

test('refuses an unrelated public draft and a non-release context before business writes', async () => {
  const f = fixture({ changeDraft: content => { content.organizations[0].name = '另一项尚未发布的名称'; } });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'UNRELATED_PUBLIC_CHANGES');
  assert.deepEqual(f.writes(), []);
  assert.equal(f.published.revision, 130);
  assert.equal(f.calls.at(-1), 'POST /api/admin/logout');
  f.calls.length = 0;
  const outsideRelease = await publishGameWhistle({ env: { ...env, GITHUB_REF: 'refs/heads/fixture' }, fetchFn: f.fetchFn, logoBytes });
  assert.equal(outsideRelease.ok, false);
  assert.deepEqual(f.calls, []);
});

test('refuses to bundle unpublished metadata changes from the existing GameWhistle row', async () => {
  const f = fixture({ existing: { visibility: 'public', website: 'https://example.invalid/current' },
    changeDraft: content => { content.organizations.find(row => row.id === existingId).website = 'https://example.invalid/pending'; } });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(result.failure, 'UNRELATED_PUBLIC_CHANGES');
  assert.deepEqual(f.writes(), []);
  assert.equal(f.published.revision, 130);
});

test('confirms lost upload, save and publish receipts through authoritative reads without repeating writes', async () => {
  const f = fixture({ loseUploadResponse: true, loseSaveResponse: true, losePublishResponse: true });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 'published');
  assert.equal(result.revision, 132);
  assert.deepEqual(f.writes(), ['POST ' + uploadPath, 'PUT ' + draftPath, 'POST ' + publishPath]);
  assert.ok(f.calls.includes('GET ' + uploadPath + '/' + logoId));
  assert.doesNotMatch(JSON.stringify(result), new RegExp(privateNote, 'u'));
});

test('does not save or publish a mismatched upload receipt or unverifiable image after a lost receipt', async () => {
  for (const options of [{ invalidLogoReceipt: true }, { loseUploadResponse: true, invalidLogoBytes: true }]) {
    const f = fixture(options);
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.deepEqual(f.writes(), ['POST ' + uploadPath]);
    assert.equal(f.published.revision, 130);
  }
});
