import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { toPublicContent, validateContent } from '../shared/content-schema.mjs';
import { MAX_PORTRAIT_BYTES, normalizePortraitBytes } from '../shared/portrait-codec.mjs';
import { eventConfig } from '../src/config/event.mjs';
import { publicContentEnvelope } from '../src/lib/public-content-refresh.mjs';

const API = 'https://api.artdico.host', SITE = 'https://artdico.host';
const DRAFT = '/api/admin/content', PUBLISH = DRAFT + '/publish', PUBLIC = '/api/public/content';
const LOGIN = '/api/admin/login', LOGOUT = '/api/admin/logout', PORTRAITS = '/api/admin/portraits';
const COOKIE = '__Secure-artdico_staff_session';
const SESSION_COOKIE = /^__Secure-artdico_staff_session=([A-Za-z0-9_-]{43}); Path=\/api\/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=([1-9][0-9]{0,4})$/u;
const LOGO = new URL('../deploy/content/gamewhistle.png', import.meta.url);
const LOGO_SHA = '515d0d29385c5eeb9bffea3a0997b8f757e698ee57f58870f619ef4431012e11';
const PNG = 'image/png', MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ORGANIZATION = Object.freeze({ id: 'organization-gamewhistle', name: 'GameWhistle', website: '',
  participation: 'undecided', status: 'pending', visibility: 'public', publicConsent: false, internalNotes: '' });
const NAMES = new Set(['gamewhistle', '游戏哨子', '遊戲哨子', 'gamewhistle游戏哨子', '游戏哨子gamewhistle',
  'gamewhistle遊戲哨子', '遊戲哨子gamewhistle']);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const revision = value => Number.isSafeInteger(value) && value >= 0;
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value)
  && Buffer.from(value, 'base64url').toString('base64url') === value;
const nameMatches = name => NAMES.has(name.normalize('NFKC').toLowerCase().replace(/[\s()·・-]+/gu, ''));
const publicLogo = id => '/api/public/portraits/' + id;
const unchangedOrganizationFields = ({ name, visibility, logoId, logoUrl, ...fields }) => fields;
class GameWhistlePublicationError extends Error {}
function fail(code) { throw new GameWhistlePublicationError(code); }

function targetOrganization(organizations) {
  const matches = organizations.filter(row => nameMatches(row.name));
  if (matches.length > 1 || organizations.some(row => row.id === ORGANIZATION.id && !nameMatches(row.name))) fail('ORGANIZATION_CONFLICT');
  return matches[0] ?? null;
}

function publicRecord(value) {
  if (!publicContentEnvelope(value, { eventId: eventConfig.id }) || !Array.isArray(value.content.organizations)) fail('INVALID_PUBLIC_SNAPSHOT');
  return value;
}

function unrelated({ organizations, guestAttendance, ...content }, targetId) {
  return { ...content, organizations: organizations.filter(row => row.id !== targetId), ...(guestAttendance ? {
    guestAttendance: { schemaVersion: guestAttendance.schemaVersion, confirmedGuestIds: guestAttendance.confirmedGuestIds },
  } : {}) };
}

function prepareDraft(state, baseline, currentPublic, logoId) {
  const { content } = state.draft;
  const existing = targetOrganization(content.organizations);
  if (currentPublic && currentPublic.id !== existing?.id) fail('ORGANIZATION_CONFLICT');
  if (!currentPublic && existing && ['website', 'participation', 'status', 'publicConsent'].some(key => existing[key] !== ORGANIZATION[key])) {
    fail('UNRELATED_PUBLIC_CHANGES');
  }
  const row = { ...(existing ?? ORGANIZATION), name: ORGANIZATION.name, logoId, visibility: 'public' };
  const organizations = existing ? content.organizations.map(item => item.id === existing.id ? row : item) : [...content.organizations, row];
  const next = { ...content, organizations };
  const checked = validateContent(next);
  if (!checked.valid || !isDeepStrictEqual(checked.value, next)) fail('INVALID_DRAFT_CHANGE');
  const preview = state.attendancePreview;
  if (preview?.status !== 'ready' || preview.contentRevision !== state.draft.revision
    || !revision(preview.guestAttendance?.sourceRevision)) fail('ATTENDANCE_UNAVAILABLE');
  let projected;
  try { projected = toPublicContent(next, { guestAttendance: preview.guestAttendance }); }
  catch { fail('INVALID_PUBLIC_PROJECTION'); }
  if (!isDeepStrictEqual(unrelated(projected, row.id), unrelated(baseline.content, row.id))) fail('UNRELATED_PUBLIC_CHANGES');
  const projectedRow = targetOrganization(projected.organizations);
  if (projectedRow?.logoUrl !== publicLogo(logoId)) fail('INVALID_PUBLIC_PROJECTION');
  if (currentPublic && (projected.organizations.indexOf(projectedRow) !== baseline.content.organizations.indexOf(currentPublic)
    || !isDeepStrictEqual(unchangedOrganizationFields(projectedRow), unchangedOrganizationFields(currentPublic)))) fail('UNRELATED_PUBLIC_CHANGES');
  return { next, projected, organizationId: row.id };
}

async function readResponse(response, url, status, png) {
  const length = response?.headers?.get('content-length'), max = png ? MAX_PORTRAIT_BYTES : MAX_RESPONSE_BYTES;
  const type = response?.headers?.get('content-type') ?? '';
  if (response?.status !== status || response.redirected || response.url && response.url !== url
    || (png ? type !== PNG : !/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(type))
    || !/(?:^|,)\s*no-store\s*(?:,|$)/iu.test(response.headers.get('cache-control') ?? '')
    || ![null, 'identity'].includes(response.headers.get('content-encoding')) || !response.body
    || length !== null && (!/^\d+$/u.test(length ?? '') || Number(length) > max)) {
    await response?.body?.cancel();
    throw new Error('Unexpected response');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > max) throw new Error('Response too large');
    chunks.push(Buffer.from(chunk));
  }
  if (length !== null && bytes !== Number(length)) throw new Error('Unexpected response length');
  const result = Buffer.concat(chunks, bytes);
  return png ? result : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result));
}

/** Publish the organizer's supplied logo once, through the normal staff workflow. */
export async function publishGameWhistle({ env = process.env, fetchFn = fetch, logoBytes } = {}) {
  const output = { ok: false, revision: null, organizationId: null, logoId: null, logoUploads: 0, draftWrites: 0, publishWrites: 0 };
  let session, failure = 'INVALID_RELEASE_CONTEXT';

  async function request(path, { method = 'GET', body, status = 200, png = false } = {}) {
    const url = API + path, publicRead = path.startsWith('/api/public/'), authenticated = !publicRead && path !== LOGIN;
    const response = await fetchFn(url, {
      method, redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15_000),
      headers: { Accept: png ? PNG : 'application/json', 'Accept-Encoding': 'identity', Origin: publicRead ? SITE : API,
        ...(authenticated ? { Cookie: session.cookie, ...(method === 'GET' ? {} : { 'x-csrf-token': session.csrf }) } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await readResponse(response, url, status, png);
    if (path !== LOGIN && path !== LOGOUT && response.headers.has('set-cookie')) throw new Error('Unexpected cookie');
    if (path.startsWith('/api/public/portraits/') && response.headers.get('access-control-allow-origin') !== SITE) throw new Error('Unexpected image access policy');
    return { data, headers: response.headers };
  }

  async function readDraft(baseline) {
    const { data } = await request(DRAFT);
    const checked = validateContent(data?.draft?.content);
    if (!revision(data?.draft?.revision) || data.draft.revision < baseline.revision || !checked.valid
      || !Array.isArray(checked.value.organizations) || !isDeepStrictEqual(checked.value, data.draft.content)
      || !isDeepStrictEqual(data.published, baseline)) fail('DRAFT_OR_PUBLICATION_CHANGED');
    return data;
  }

  async function verifyLogo(path, bytes, logoId) {
    const verified = (await request(path, { png: true })).data;
    if (!verified.equals(bytes) || sha256(verified) + '.png' !== logoId) throw new Error('Image readback mismatch');
  }

  try {
    if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== 'kunanli/artdicohost'
      || env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_EVENT_NAME !== 'push'
      || !/^[a-f0-9]{40}$/u.test(env.GITHUB_SHA ?? '') || typeof fetchFn !== 'function') fail(failure);
    failure = 'INVALID_ASSET';
    const source = logoBytes === undefined ? await readFile(LOGO) : Buffer.from(logoBytes);
    if (logoBytes === undefined && sha256(source) !== LOGO_SHA) fail(failure);
    const bytes = normalizePortraitBytes(source, PNG), logoId = sha256(bytes) + '.png';
    output.logoId = logoId;

    failure = 'PUBLIC_READ_UNAVAILABLE';
    const baseline = publicRecord((await request(PUBLIC)).data), currentPublic = targetOrganization(baseline.content.organizations);
    output.revision = baseline.revision;
    failure = 'AUTHENTICATION_UNAVAILABLE';
    const username = env.ARTDICO_ADMIN_USERNAME, password = env.ARTDICO_ADMIN_PASSWORD;
    if (typeof username !== 'string' || !username.trim() || username.length > 320 || /[\u0000-\u001f\u007f]/u.test(username)
      || typeof password !== 'string' || Buffer.byteLength(password) < 12 || Buffer.byteLength(password) > 1024) fail(failure);
    const { data: login, headers } = await request(LOGIN, { method: 'POST', body: { username, password } });
    const cookies = headers.getSetCookie(), cookie = cookies.length === 1 && SESSION_COOKIE.exec(cookies[0]);
    if (!cookie || !token(cookie[1]) || Number(cookie[2]) > 86400 || !token(login?.csrfToken)) fail(failure);
    session = { cookie: COOKIE + '=' + cookie[1], csrf: login.csrfToken };
    if (!Array.isArray(login.user?.roles) || !['editor', 'publisher'].every(role => login.user.roles.includes(role))) fail('STAFF_ROLE_UNAVAILABLE');

    failure = 'DRAFT_READ_UNAVAILABLE';
    let state = await readDraft(baseline);
    const currentDraft = targetOrganization(state.draft.content.organizations);
    const alreadyPublished = currentPublic?.name === ORGANIZATION.name && currentPublic.logoId === logoId && currentPublic.logoUrl === publicLogo(logoId)
      && currentDraft?.id === currentPublic.id && currentDraft.name === ORGANIZATION.name && currentDraft.logoId === logoId && currentDraft.visibility === 'public';
    if (alreadyPublished) {
      output.organizationId = currentPublic.id;
    } else {
      let candidate = prepareDraft(state, baseline, currentPublic, logoId);
      output.organizationId = candidate.organizationId;
      if (currentDraft?.logoId !== logoId) {
        failure = 'UPLOAD_UNCONFIRMED';
        output.logoUploads++;
        let upload;
        try { upload = await request(PORTRAITS, { method: 'POST', status: 201, body: { contentType: PNG, dataBase64: bytes.toString('base64') } }); }
        catch { await verifyLogo(PORTRAITS + '/' + logoId, bytes, logoId); }
        if (upload && !isDeepStrictEqual(upload.data?.portrait, { id: logoId, contentType: PNG, bytes: bytes.length })) fail(failure);
        const afterUpload = await readDraft(baseline);
        if (!isDeepStrictEqual(state.draft, afterUpload.draft)) fail('DRAFT_OR_PUBLICATION_CHANGED');
        state = afterUpload;
        candidate = prepareDraft(state, baseline, currentPublic, logoId);
      }
      if (!isDeepStrictEqual(state.draft.content, candidate.next)) {
        const expectedRevision = state.draft.revision;
        failure = 'DRAFT_WRITE_UNCONFIRMED';
        output.draftWrites++;
        try { await request(DRAFT, { method: 'PUT', body: { expectedRevision, content: candidate.next } }); }
        catch { /* A fresh authenticated read is the only write proof. */ }
        state = await readDraft(baseline);
        if (state.draft.revision !== expectedRevision + 1 || !isDeepStrictEqual(state.draft.content, candidate.next)) fail(failure);
      }
      const { projected } = prepareDraft(state, baseline, currentPublic, logoId);
      failure = 'PUBLISH_UNCONFIRMED';
      output.publishWrites++;
      try { await request(PUBLISH, { method: 'POST', body: { expectedRevision: state.draft.revision,
        expectedContactsRevision: state.attendancePreview.guestAttendance.sourceRevision } }); }
      catch { /* Verify the exact frozen projection without retrying the write. */ }
      const live = publicRecord((await request(PUBLIC)).data);
      if (live.revision !== state.draft.revision || !isDeepStrictEqual(live.content, projected)) fail(failure);
      output.revision = live.revision;
    }
    failure = 'LOGO_READBACK_UNCONFIRMED';
    await verifyLogo(publicLogo(logoId), bytes, logoId);
    output.ok = true;
    output.status = alreadyPublished ? 'already_published' : 'published';
    failure = null;
  } catch (error) {
    if (error instanceof GameWhistlePublicationError) failure = error.message;
  } finally {
    if (session) {
      try { if ((await request(LOGOUT, { method: 'POST', body: {} })).data?.ok !== true) throw new Error('Logout failed'); }
      catch { failure ??= 'LOGOUT_UNAVAILABLE'; }
    }
  }
  if (!failure) return output;
  const { status, ...result } = output;
  return { ...result, ok: false, failure };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = process.argv.length === 2 ? await publishGameWhistle() : { ok: false, failure: 'INVALID_RELEASE_CONTEXT' };
  console.log('GameWhistle organization publication ' + JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
