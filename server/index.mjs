/* =====================================================================
   WORKSPACE HTTP SERVER (static dist/ + /api/* GitHub sync)
   Zero external npm dependencies; binds strictly to configured hosts.
   ===================================================================== */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSETS_DIR, findLocalAsset, loadConfig, loadMeta, loadStudioEnrichment, loadT3ThreadsByRoot, saveConfig, saveMeta } from './config.mjs';
import {
  ensureStandardLabels,
  escHtml,
  ghFetch,
  htmlToMarkdown,
  listAccessibleRepos,
  markdownToHtml,
  mutateChecklistInMarkdown,
  priorityFromIssue,
  priorityLabelFor,
  splitChecklistFromMarkdown,
  statusFromIssue,
  statusLabelFor,
  visibleLabelsFromIssue,
  fetchRepoSnapshot,
} from './github.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const PORT = Number(process.env.PORT || 4173);
const BIND_HOSTS = (process.env.BIND_HOSTS || '127.0.0.1')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip',
};

const FILES_DIR = path.join(ASSETS_DIR, 'files');
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
const ACTIVE_FILE_EXTS = new Set(['.html', '.htm', '.xhtml', '.svg', '.svgz', '.xml', '.js', '.mjs', '.cjs']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const EXTRA_ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);
const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', ...BIND_HOSTS.map(h => h.toLowerCase()), ...EXTRA_ALLOWED_HOSTS]);
const HAS_WILDCARD_BIND = BIND_HOSTS.some(h => h === '0.0.0.0' || h === '::');

function fileTypeFromName(name) {
  const e = path
    .extname(String(name || ''))
    .slice(1)
    .toLowerCase();
  if (e === 'pdf') return 'pdf';
  if (e === 'fig') return 'fig';
  if (['zip', 'tar', 'gz'].includes(e)) return 'zip';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic'].includes(e)) return 'img';
  if (['xlsx', 'xls', 'csv', 'numbers'].includes(e)) return 'sheet';
  if (['doc', 'docx', 'txt', 'md', 'pages', 'rtf'].includes(e)) return 'doc';
  if (['js', 'ts', 'json', 'html', 'css', 'py'].includes(e)) return 'code';
  return 'other';
}

function formatBytes(b) {
  if (b < 1024) return `${b} B`;
  if (b < 1048576) return `${Math.round(b / 1024)} KB`;
  return `${(b / 1048576).toFixed(1)} MB`;
}

function makeStoredFile(name) {
  const id = `f_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const ext = path
    .extname(name)
    .replace(/[^a-zA-Z0-9.]/g, '')
    .slice(0, 12);
  return { id, storedName: `${id}${ext}` };
}

function hydrateFileRecord(f) {
  return {
    id: f.id,
    name: f.name,
    type: f.type || fileTypeFromName(f.name),
    size: f.size || formatBytes(f.sizeBytes || 0),
    project: f.project || null,
    task: f.task || null,
    by: f.by || 'm1',
    at: f.at || Date.now(),
    url: `/api/files/${encodeURIComponent(f.id)}`,
  };
}

let cache = { at: 0, payload: null, inflight: null };

function isoDateOnly(iso) {
  return iso ? String(iso).slice(0, 10) : null;
}

function minsSince(iso) {
  if (!iso) return 0;
  return Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
}

function mapSnapshotToWorkspace(cfg, snapshots, meta, studioByRepo, t3ByRoot, user) {
  const meId = 'm1';
  const localAvatar = findLocalAsset('avatar');
  const localLogo = findLocalAsset('logo');
  const membersMap = new Map();
  membersMap.set(meId, {
    id: meId,
    name: cfg.workspace?.owner || user?.name || user?.login || 'Owner',
    login: user?.login || '',
    email: user?.email || '',
    avatarUrl: localAvatar ? '/api/assets/avatar' : cfg.workspace?.avatarUrl || user?.avatar_url || null,
    role: 'Owner',
    team: 'ops',
    title: cfg.workspace?.title || 'Maintainer',
    c: '#5A67D8',
    status: 'active',
    last: 0,
    tz: cfg.workspace?.timezone || 'UTC',
  });

  const ensureMember = ghUser => {
    if (!ghUser?.login) return null;
    if (user?.login && ghUser.login.toLowerCase() === user.login.toLowerCase()) return meId;
    const id = `gh:${ghUser.login}`;
    if (!membersMap.has(id)) {
      membersMap.set(id, {
        id,
        name: ghUser.login,
        login: ghUser.login,
        email: '',
        avatarUrl: ghUser.avatar_url || null,
        role: 'Member',
        team: 'eng',
        title: 'GitHub Collaborator',
        c: '#3B82C4',
        status: 'active',
        last: 120,
        tz: '',
      });
    }
    return id;
  };

  const projects = [];
  const tasks = [];
  const activity = [];
  const storedFiles = Array.isArray(meta.files) ? meta.files.map(hydrateFileRecord) : [];
  const files = [...storedFiles];
  const filesByTask = new Map();
  for (const f of storedFiles) {
    if (!f.task) continue;
    const arr = filesByTask.get(f.task) || [];
    arr.push(f);
    filesByTask.set(f.task, arr);
  }
  const t3Base = (cfg.workspace?.t3BaseUrl || '').replace(/\/+$/, '');

  snapshots.forEach((snap, idx) => {
    const { repoCfg, repoInfo, issues, prs, milestones, commits, error } = snap;
    const slug = `${repoCfg.owner}/${repoCfg.repo}`;
    const pid = `gh:${slug}`;
    const studio = studioByRepo.get(slug.toLowerCase()) || null;
    const pMeta = meta.projects?.[pid] || {};
    const t3Threads = studio?.repoPath ? t3ByRoot.get(studio.repoPath) || [] : [];
    const openPrs = (prs || []).filter(p => p.state === 'open');
    const latestMilestoneDue = (milestones || [])
      .filter(m => m.state === 'open' && m.due_on)
      .map(m => isoDateOnly(m.due_on))
      .sort()[0];

    const projectStatus = pMeta.status || (error ? 'risk' : 'active');
    projects.push({
      id: pid,
      key: repoCfg.key || repoCfg.repo.slice(0, 3).toUpperCase(),
      name: repoCfg.name || repoInfo?.name || repoCfg.repo,
      icon: repoCfg.icon || 'folder-kanban',
      color: repoCfg.color || 'blue',
      status: projectStatus,
      team: repoCfg.team || 'eng',
      lead: meId,
      due: pMeta.due || latestMilestoneDue || isoDateOnly(new Date(Date.now() + 30 * 86400000).toISOString()),
      start: pMeta.start || isoDateOnly(repoInfo?.created_at || new Date().toISOString()),
      fav: Boolean(pMeta.fav),
      private: Boolean(repoInfo?.private),
      members: [meId],
      desc: typeof pMeta.desc === 'string' ? pMeta.desc : studio?.purpose || repoInfo?.description || `GitHub repository ${slug}`,
      milestones: (milestones || []).filter(m => m.due_on).map(m => ({ id: `ms:${m.number}`, name: m.title, date: isoDateOnly(m.due_on), state: m.state })),
      last: minsSince(repoInfo?.pushed_at),
      github: {
        owner: repoCfg.owner,
        repo: repoCfg.repo,
        fullName: slug,
        url: repoInfo?.html_url || `https://github.com/${slug}`,
        defaultBranch: repoInfo?.default_branch || 'main',
        openPrCount: openPrs.length,
        openPrs: openPrs.slice(0, 10).map(pr => ({
          number: pr.number,
          title: pr.title,
          url: pr.html_url,
          draft: Boolean(pr.draft),
          author: pr.user?.login || '',
          updatedAt: pr.updated_at,
        })),
        error: error || null,
      },
      studio: studio
        ? {
            liveUrl: studio.liveUrl,
            repoPath: studio.repoPath,
            tier: studio.tier,
            seat: studio.seat,
            stack: studio.stack,
            t3Url: t3Base,
            t3Threads,
          }
        : { t3Url: t3Base, t3Threads },
    });

    for (const issue of issues || []) {
      const tid = `gh:${slug}#${issue.number}`;
      const tMeta = meta.tasks?.[tid] || {};
      const { subtasks, prose } = splitChecklistFromMarkdown(issue.body || '');
      const relatedPrs = openPrs.filter(pr => {
        const ref = `#${issue.number}`;
        return (pr.title || '').includes(ref) || (pr.body || '').includes(ref);
      });
      const prLinksHtml = relatedPrs
        .map(pr => `<p>Linked PR: <a href="${escHtml(pr.html_url)}" target="_blank" rel="noopener noreferrer">#${pr.number} ${escHtml(pr.title)}</a></p>`)
        .join('');
      const ghLinkHtml = `<p><a href="${escHtml(issue.html_url)}" target="_blank" rel="noopener noreferrer">GitHub ${escHtml(slug)}#${issue.number}</a></p>`;

      tasks.push({
        id: tid,
        key: `${repoCfg.key}-${issue.number}`,
        project: pid,
        title: issue.title,
        status: statusFromIssue(issue),
        assignee: ensureMember(issue.assignee),
        priority: priorityFromIssue(issue),
        due: tMeta.due ?? isoDateOnly(issue.milestone?.due_on) ?? null,
        start: tMeta.start ?? null,
        labels: visibleLabelsFromIssue(issue),
        subtasks,
        attachments: filesByTask.get(tid) || [],
        deps: [],
        desc: `${markdownToHtml(prose)}${prLinksHtml}${ghLinkHtml}`,
        rawBody: issue.body || '',
        estimate: tMeta.estimate ?? null,
        created: Date.parse(issue.created_at) || Date.now(),
        updated: Date.parse(issue.updated_at) || Date.now(),
        completedAt: issue.closed_at ? Date.parse(issue.closed_at) : null,
        order: tMeta.order ?? idx * 1000 + issue.number,
        fav: Boolean(tMeta.fav),
        recur: tMeta.recur ?? null,
        archived: Boolean(meta.archivedTasks?.[tid]),
        github: {
          owner: repoCfg.owner,
          repo: repoCfg.repo,
          number: issue.number,
          url: issue.html_url,
          state: issue.state,
          commentsCount: issue.comments || 0,
          labels: (issue.labels || []).map(l => l.name),
          milestone: issue.milestone ? { number: issue.milestone.number, title: issue.milestone.title } : null,
          relatedPrs: relatedPrs.map(pr => ({ number: pr.number, title: pr.title, url: pr.html_url })),
        },
      });
    }

    for (const pr of openPrs.slice(0, 6)) {
      activity.push({
        id: `pr:${slug}#${pr.number}`,
        by: ensureMember(pr.user) || meId,
        verb: pr.draft ? 'opened draft PR' : 'opened PR',
        task: null,
        project: pid,
        at: Date.parse(pr.updated_at) || Date.now(),
        extra: `#${pr.number} ${pr.title}`,
        url: pr.html_url,
      });
    }
    for (const c of (commits || []).slice(0, 5)) {
      const msg = (c.commit?.message || '').split('\n')[0];
      activity.push({
        id: `cm:${slug}:${c.sha.slice(0, 7)}`,
        by: ensureMember(c.author) || meId,
        verb: 'pushed commit',
        task: null,
        project: pid,
        at: Date.parse(c.commit?.author?.date || '') || Date.now(),
        extra: `${c.sha.slice(0, 7)} · ${msg}`,
        url: c.html_url,
      });
    }
  });

  activity.sort((a, b) => b.at - a.at);

  return {
    syncedAt: Date.now(),
    cacheTtlSeconds: cfg.cacheTtlSeconds || 120,
    ws: {
      name: cfg.workspace?.name || 'GitHub Workspace',
      url: cfg.workspace?.url || 'workspace',
      c: '#1D1C1A',
      logoUrl: localLogo ? '/api/assets/logo' : cfg.workspace?.logoUrl || null,
      t3BaseUrl: t3Base,
    },
    workspaces: [{ id: 'w1', name: cfg.workspace?.name || 'GitHub Workspace', c: '#1D1C1A', plan: 'GitHub Sync' }],
    me: meId,
    members: [...membersMap.values()],
    teams:
      Array.isArray(cfg.teams) && cfg.teams.length
        ? cfg.teams
        : [
            { id: 'ops', name: 'Operations', icon: 'globe', c: '#23918A', desc: 'Operations and governance.' },
            { id: 'research', name: 'Research', icon: 'flask-conical', c: '#C48A1E', desc: 'Research, validation, and benchmarks.' },
            { id: 'eng', name: 'Engineering', icon: 'code', c: '#3B82C4', desc: 'Apps, APIs, and infrastructure.' },
          ],
    projects,
    projOrder: [...new Set([...meta.projOrder, ...projects.map(p => p.id)])],
    tasks,
    comments: [],
    activity: activity.slice(0, 80),
    notifs: [],
    files,
    events: [],
    savedViews: [],
    recentSearches: [],
    sessions: [],
    invoices: [],
    tfa: false,
    trackedRepos: cfg.repos,
    config: cfg.workspace,
  };
}

async function buildWorkspacePayload(forceRefresh = false) {
  const cfg = loadConfig();
  const ttlMs = (cfg.cacheTtlSeconds || 120) * 1000;
  if (!forceRefresh && cache.payload && Date.now() - cache.at < ttlMs) {
    return { ...cache.payload, fromCache: true };
  }
  if (!forceRefresh && cache.inflight) return cache.inflight;

  cache.inflight = (async () => {
    const meta = loadMeta();
    const studioByRepo = loadStudioEnrichment();
    const t3ByRoot = await loadT3ThreadsByRoot();
    const user = await ghFetch('/user').catch(() => null);
    const snapshots = await Promise.all(
      cfg.repos.map(async repoCfg => {
        try {
          return await fetchRepoSnapshot(repoCfg);
        } catch (err) {
          return { repoCfg, repoInfo: null, issues: [], prs: [], milestones: [], commits: [], error: err.message };
        }
      }),
    );
    const payload = mapSnapshotToWorkspace(cfg, snapshots, meta, studioByRepo, t3ByRoot, user);
    cache.at = Date.now();
    cache.payload = payload;
    return { ...payload, fromCache: false };
  })();

  try {
    return await cache.inflight;
  } finally {
    cache.inflight = null;
  }
}

function invalidateCache() {
  cache.at = 0;
  cache.payload = null;
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

async function readRawBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`File exceeds ${formatBytes(maxBytes)} limit`);
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveAssetFile(filePath, res) {
  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  fs.createReadStream(filePath).pipe(res);
}

function serveStatic(reqPath, res) {
  if (reqPath === '/favicon.svg') {
    const custom = findLocalAsset('logo');
    if (custom && custom.endsWith('.svg')) return serveAssetFile(custom, res);
  }
  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
  let filePath = path.join(DIST_DIR, safePath === '/' ? 'index.html' : safePath);
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, 'index.html');
  }
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('dist/ not built yet. Run npm run build.');
    return;
  }
  const ext = path.extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  fs.createReadStream(filePath).pipe(res);
}

async function resolveAssigneeLogins(body) {
  if (typeof body.assigneeLogin === 'string' && body.assigneeLogin.trim()) {
    return [body.assigneeLogin.trim()];
  }
  if (body.assignee === 'm1') {
    const user = await ghFetch('/user').catch(() => null);
    return user?.login ? [user.login] : [];
  }
  if (typeof body.assignee === 'string' && body.assignee.startsWith('gh:')) {
    const login = body.assignee.slice(3).trim();
    return login ? [login] : [];
  }
  return [];
}

function forbidden(message) {
  const err = new Error(message);
  err.status = 403;
  return err;
}

function parseOriginUrl(raw, label) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw forbidden(`Invalid ${label} header`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw forbidden(`Invalid ${label} header`);
  }
  return u;
}

function verifyWriteOrigin(req) {
  const hostHeader = req.headers.host;
  if (!hostHeader) throw forbidden('Missing Host header');
  let parsedHost;
  try {
    parsedHost = new URL(`http://${hostHeader}`);
  } catch {
    throw forbidden('Invalid Host header');
  }
  if (!HAS_WILDCARD_BIND && !ALLOWED_LOCAL_HOSTS.has(parsedHost.hostname.toLowerCase())) {
    throw forbidden('Disallowed Host header');
  }
  const secFetchSite = req.headers['sec-fetch-site'];
  if (secFetchSite && secFetchSite !== 'same-origin') {
    throw forbidden('Cross-site request blocked');
  }
  const sourceHeader = req.headers.origin !== undefined ? ['Origin', req.headers.origin] : req.headers.referer ? ['Referer', req.headers.referer] : null;
  if (sourceHeader) {
    const [label, raw] = sourceHeader;
    if (parseOriginUrl(raw, label).host.toLowerCase() !== parsedHost.host.toLowerCase()) {
      throw forbidden('Cross-origin write blocked');
    }
  }
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (WRITE_METHODS.has(m)) verifyWriteOrigin(req);

  if (m === 'GET' && p === '/api/health') {
    return sendJson(res, 200, { ok: true, cachedAt: cache.at || null });
  }

  if (m === 'GET' && (p === '/api/assets/logo' || p === '/api/assets/avatar')) {
    const file = findLocalAsset(p.endsWith('/logo') ? 'logo' : 'avatar');
    if (!file) return sendJson(res, 404, { error: 'Asset not found' });
    return serveAssetFile(file, res);
  }

  if (m === 'POST' && p === '/api/files') {
    const rawName = req.headers['x-file-name'] ? decodeURIComponent(String(req.headers['x-file-name'])) : 'file';
    const baseName = path.basename(rawName).replace(/[\r\n\0]/g, '_') || 'file';
    const project = req.headers['x-project-id'] ? decodeURIComponent(String(req.headers['x-project-id'])) : null;
    const task = req.headers['x-task-id'] ? decodeURIComponent(String(req.headers['x-task-id'])) : null;
    const buf = await readRawBody(req);
    const { id, storedName } = makeStoredFile(baseName);
    fs.mkdirSync(FILES_DIR, { recursive: true, mode: 0o700 });
    const dest = path.join(FILES_DIR, storedName);
    fs.writeFileSync(dest, buf, { mode: 0o600 });
    const record = {
      id,
      name: baseName,
      storedName,
      type: fileTypeFromName(baseName),
      size: formatBytes(buf.length),
      sizeBytes: buf.length,
      project: project || null,
      task: task || null,
      by: 'm1',
      at: Date.now(),
    };
    const meta = loadMeta();
    meta.files.unshift(record);
    saveMeta(meta);
    invalidateCache();
    return sendJson(res, 201, { ok: true, file: hydrateFileRecord(record) });
  }

  const fileDupMatch = p.match(/^\/api\/files\/([^/]+)\/duplicate$/);
  if (m === 'POST' && fileDupMatch) {
    const fileId = decodeURIComponent(fileDupMatch[1]);
    const meta = loadMeta();
    const idx = meta.files.findIndex(f => f.id === fileId);
    if (idx === -1) return sendJson(res, 404, { error: 'File not found' });
    const rec = meta.files[idx];
    const srcPath = path.join(FILES_DIR, path.basename(rec.storedName || ''));
    if (!fs.existsSync(srcPath)) return sendJson(res, 404, { error: 'File missing on disk' });
    const copyName = /\.[a-z0-9]+$/i.test(rec.name || '') ? rec.name.replace(/(\.[^.]+)$/, ' copy$1') : `${rec.name || 'file'} copy`;
    const { id, storedName } = makeStoredFile(copyName);
    fs.mkdirSync(FILES_DIR, { recursive: true, mode: 0o700 });
    const destPath = path.join(FILES_DIR, storedName);
    fs.copyFileSync(srcPath, destPath);
    fs.chmodSync(destPath, 0o600);
    const copyRec = {
      ...rec,
      id,
      name: copyName,
      storedName,
      type: fileTypeFromName(copyName),
      by: 'm1',
      at: Date.now(),
    };
    meta.files.splice(idx + 1, 0, copyRec);
    saveMeta(meta);
    invalidateCache();
    return sendJson(res, 201, { ok: true, file: hydrateFileRecord(copyRec) });
  }

  const fileMatch = p.match(/^\/api\/files\/([^/]+)$/);
  if (fileMatch) {
    const fileId = decodeURIComponent(fileMatch[1]);
    const meta = loadMeta();
    const idx = meta.files.findIndex(f => f.id === fileId);
    if (idx === -1) return sendJson(res, 404, { error: 'File not found' });
    const rec = meta.files[idx];
    const filePath = path.join(FILES_DIR, path.basename(rec.storedName || ''));
    if (m === 'GET') {
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: 'File missing on disk' });
      const ext = path.extname(rec.name || '').toLowerCase();
      const isActive = ACTIVE_FILE_EXTS.has(ext);
      const isSvg = ext === '.svg';
      const disp = isActive || url.searchParams.get('download') === '1' ? 'attachment' : 'inline';
      const contentType = isSvg ? 'image/svg+xml' : isActive ? 'application/octet-stream' : MIME[ext] || 'application/octet-stream';
      const safeHeaderName = String(rec.name || 'file').replace(/["\r\n]/g, '_');
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `${disp}; filename="${safeHeaderName}"`,
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        ...(isActive ? { 'Content-Security-Policy': "sandbox; default-src 'none'" } : {}),
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
    if (m === 'PATCH') {
      const { name } = await readBody(req);
      const cleanName = path
        .basename(String(name || ''))
        .replace(/[\r\n\0]/g, '_')
        .trim();
      if (!cleanName) return sendJson(res, 400, { error: 'File name is required' });
      rec.name = cleanName;
      rec.type = fileTypeFromName(cleanName);
      saveMeta(meta);
      invalidateCache();
      return sendJson(res, 200, { ok: true, file: hydrateFileRecord(rec) });
    }
    if (m === 'DELETE') {
      meta.files.splice(idx, 1);
      saveMeta(meta);
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        /* ignore if already removed */
      }
      invalidateCache();
      return sendJson(res, 200, { ok: true });
    }
  }

  if (m === 'GET' && p === '/api/workspace') {
    const force = url.searchParams.get('refresh') === '1';
    const data = await buildWorkspacePayload(force);
    return sendJson(res, 200, data);
  }

  if (m === 'GET' && p === '/api/github/repos') {
    const repos = await listAccessibleRepos();
    const cfg = loadConfig();
    const tracked = new Set(cfg.repos.map(r => `${r.owner}/${r.repo}`.toLowerCase()));
    return sendJson(
      res,
      200,
      repos.map(r => ({ ...r, tracked: tracked.has(r.fullName.toLowerCase()) })),
    );
  }

  if (m === 'POST' && p === '/api/repos/track') {
    const body = await readBody(req);
    const { owner, repo, name, desc, due, key, color, icon, team } = body;
    if (!owner || !repo) return sendJson(res, 400, { error: 'owner and repo are required' });
    if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
      return sendJson(res, 400, { error: 'Invalid owner or repo name' });
    }
    const repoInfo = await ghFetch(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`).catch(err => {
      if (err.status === 404) {
        const notFound = new Error(`Repository ${owner}/${repo} not found or inaccessible on GitHub`);
        notFound.status = 404;
        throw notFound;
      }
      if (err.status === 401 || err.status === 403) throw err;
      return null;
    });
    const canonicalOwner = repoInfo?.owner?.login || owner;
    const canonicalRepo = repoInfo?.name || repo;
    const cfg = loadConfig();
    let entry = cfg.repos.find(r => r.owner.toLowerCase() === canonicalOwner.toLowerCase() && r.repo.toLowerCase() === canonicalRepo.toLowerCase());
    if (!entry) {
      const used = new Set(cfg.repos.map(r => r.key));
      let k = (key || canonicalRepo.slice(0, 3)).toUpperCase().replace(/[^A-Z0-9]/g, '');
      while (used.has(k)) k = `${k.slice(0, 2)}${used.size}`;
      entry = {
        owner: canonicalOwner,
        repo: canonicalRepo,
        key: k || 'GH',
        name: name || canonicalRepo,
        color: color || 'blue',
        icon: icon || 'folder-kanban',
        team: team || 'eng',
      };
      cfg.repos.push(entry);
      saveConfig(cfg);
    }
    if ((typeof desc === 'string' && desc.trim()) || due) {
      const meta = loadMeta();
      const pid = `gh:${canonicalOwner}/${canonicalRepo}`;
      meta.projects[pid] = {
        ...(meta.projects[pid] || {}),
        ...(typeof desc === 'string' && desc.trim() ? { desc: desc.trim() } : {}),
        ...(due ? { due } : {}),
      };
      saveMeta(meta);
    }
    invalidateCache();
    return sendJson(res, 200, { ok: true, repo: entry, repos: cfg.repos });
  }

  if (m === 'DELETE' && p === '/api/repos/track') {
    const body = await readBody(req);
    const { owner, repo } = body;
    const cfg = loadConfig();
    cfg.repos = cfg.repos.filter(r => !(r.owner.toLowerCase() === owner?.toLowerCase() && r.repo.toLowerCase() === repo?.toLowerCase()));
    saveConfig(cfg);
    invalidateCache();
    return sendJson(res, 200, { ok: true, repos: cfg.repos });
  }

  const labelMatch = p.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/labels$/);
  if (m === 'POST' && labelMatch) {
    const [, owner, repo] = labelMatch;
    const created = await ensureStandardLabels(owner, repo);
    invalidateCache();
    return sendJson(res, 200, { ok: true, created });
  }

  const commentsMatch = p.match(/^\/api\/issues\/([^/]+)\/([^/]+)\/(\d+)\/comments$/);
  if (commentsMatch) {
    const [, owner, repo, number] = commentsMatch;
    if (m === 'GET') {
      const comments = await ghFetch(`/repos/${owner}/${repo}/issues/${number}/comments?per_page=100`);
      return sendJson(
        res,
        200,
        comments.map(c => ({
          id: `ghc:${c.id}`,
          by: c.user?.login || 'github',
          avatarUrl: c.user?.avatar_url || null,
          at: Date.parse(c.created_at) || Date.now(),
          text: c.body || '',
          html: markdownToHtml(c.body || ''),
          url: c.html_url,
        })),
      );
    }
    if (m === 'POST') {
      const { body } = await readBody(req);
      if (!body?.trim()) return sendJson(res, 400, { error: 'Comment body required' });
      const created = await ghFetch(`/repos/${owner}/${repo}/issues/${number}/comments`, {
        method: 'POST',
        body: { body: body.trim() },
      });
      invalidateCache();
      return sendJson(res, 201, {
        id: `ghc:${created.id}`,
        by: created.user?.login || 'github',
        at: Date.parse(created.created_at) || Date.now(),
        text: created.body || '',
        url: created.html_url,
      });
    }
  }

  if (m === 'POST' && p === '/api/issues') {
    const {
      owner,
      repo,
      title,
      desc,
      status = 'todo',
      priority = 'none',
      labels = [],
      subtasks = [],
      start,
      due,
      estimate,
      assignee,
      assigneeLogin,
    } = await readBody(req);
    if (!owner || !repo || !title?.trim()) return sendJson(res, 400, { error: 'owner, repo, and title are required' });

    const issueLabels = [...labels.filter(l => !/^(status|priority):/i.test(l))];
    const stLbl = statusLabelFor(status);
    if (stLbl && status !== 'done') issueLabels.push(stLbl);
    const prLbl = priorityLabelFor(priority);
    if (prLbl) issueLabels.push(prLbl);

    let mdBody = htmlToMarkdown(desc || '');
    if (Array.isArray(subtasks) && subtasks.length) {
      const checklist = subtasks.map(s => `- [${s.done ? 'x' : ' '}] ${s.title}`).join('\n');
      mdBody = mdBody ? `${mdBody}\n\n${checklist}` : checklist;
    }

    const assignees = assignee || assigneeLogin ? await resolveAssigneeLogins({ assignee, assigneeLogin }) : [];
    const created = await ghFetch(`/repos/${owner}/${repo}/issues`, {
      method: 'POST',
      body: { title: title.trim(), body: mdBody, labels: issueLabels, ...(assignees.length ? { assignees } : {}) },
    });
    if (status === 'done') {
      await ghFetch(`/repos/${owner}/${repo}/issues/${created.number}`, { method: 'PATCH', body: { state: 'closed' } });
    }
    if (start || due || estimate) {
      const meta = loadMeta();
      const tid = `gh:${owner}/${repo}#${created.number}`;
      meta.tasks[tid] = { ...(meta.tasks[tid] || {}), ...(start ? { start } : {}), ...(due ? { due } : {}), ...(estimate ? { estimate } : {}) };
      saveMeta(meta);
    }
    invalidateCache();
    return sendJson(res, 201, { ok: true, number: created.number, url: created.html_url });
  }

  const issueMatch = p.match(/^\/api\/issues\/([^/]+)\/([^/]+)\/(\d+)$/);
  if (m === 'PATCH' && issueMatch) {
    const [, owner, repo, number] = issueMatch;
    const body = await readBody(req);
    const current = await ghFetch(`/repos/${owner}/${repo}/issues/${number}`);
    const patch = {};
    if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim();

    if (body.status !== undefined) {
      patch.state = body.status === 'done' ? 'closed' : 'open';
    }
    if ('assignee' in body || 'assigneeLogin' in body) {
      patch.assignees = await resolveAssigneeLogins(body);
    }
    if (body.status !== undefined || body.priority !== undefined || Array.isArray(body.labels)) {
      const curLabels = (current.labels || []).map(l => l.name);
      const curStatus = curLabels.filter(l => /^status:/i.test(l));
      const curPrio = curLabels.filter(l => /^priority:/i.test(l));
      const curOther = curLabels.filter(l => !/^(status|priority):/i.test(l));

      const nextStatus = body.status !== undefined ? (body.status === 'done' ? [] : [statusLabelFor(body.status)].filter(Boolean)) : curStatus;
      const nextPrio = body.priority !== undefined ? [priorityLabelFor(body.priority)].filter(Boolean) : curPrio;
      const nextOther = Array.isArray(body.labels) ? body.labels.filter(l => !/^(status|priority):/i.test(l)) : curOther;
      patch.labels = [...new Set([...nextStatus, ...nextPrio, ...nextOther])];
    }

    if (body.checklistOp) {
      patch.body = mutateChecklistInMarkdown(current.body || '', body.checklistOp);
    } else if (typeof body.descHtml === 'string') {
      const { subtasks } = splitChecklistFromMarkdown(current.body || '');
      const mdProse = htmlToMarkdown(body.descHtml);
      const checklist = subtasks.map(s => `- [${s.done ? 'x' : ' '}] ${s.title}`).join('\n');
      patch.body = checklist ? (mdProse ? `${mdProse}\n\n${checklist}` : checklist) : mdProse;
    }

    if (Object.keys(patch).length) {
      await ghFetch(`/repos/${owner}/${repo}/issues/${number}`, { method: 'PATCH', body: patch });
    }

    const meta = loadMeta();
    const tid = `gh:${owner}/${repo}#${number}`;
    const prev = meta.tasks[tid] || {};
    let metaChanged = false;
    for (const k of ['start', 'due', 'estimate', 'fav', 'order', 'recur']) {
      if (k in body) {
        prev[k] = body[k];
        metaChanged = true;
      }
    }
    if ('archived' in body) {
      if (body.archived) meta.archivedTasks[tid] = true;
      else delete meta.archivedTasks[tid];
      metaChanged = true;
    }
    if (metaChanged) {
      meta.tasks[tid] = prev;
      saveMeta(meta);
    }
    invalidateCache();
    return sendJson(res, 200, { ok: true });
  }

  if (m === 'PATCH' && p === '/api/meta/order') {
    const { projOrder } = await readBody(req);
    if (!Array.isArray(projOrder) || projOrder.some(id => typeof id !== 'string'))
      return sendJson(res, 400, { error: 'projOrder must be a list of project ids' });
    const meta = loadMeta();
    meta.projOrder = projOrder;
    saveMeta(meta);
    invalidateCache();
    return sendJson(res, 200, { ok: true });
  }

  const projMetaMatch = p.match(/^\/api\/meta\/([^/]+)\/([^/]+)$/);
  if (m === 'PATCH' && projMetaMatch) {
    const [, owner, repo] = projMetaMatch;
    const body = await readBody(req);
    const pid = `gh:${owner}/${repo}`;
    const meta = loadMeta();
    meta.projects[pid] = { ...(meta.projects[pid] || {}), ...body };
    saveMeta(meta);
    if (body.name || body.color || body.icon || body.team) {
      const cfg = loadConfig();
      const target = cfg.repos.find(r => r.owner === owner && r.repo === repo);
      if (target) {
        if (body.name) target.name = body.name;
        if (body.color) target.color = body.color;
        if (body.icon) target.icon = body.icon;
        if (body.team) target.team = body.team;
        saveConfig(cfg);
      }
    }
    invalidateCache();
    return sendJson(res, 200, { ok: true });
  }

  if (m === 'PATCH' && p === '/api/config') {
    const body = await readBody(req);
    const cfg = loadConfig();
    cfg.workspace = { ...cfg.workspace, ...body };
    if (typeof body.cacheTtlSeconds === 'number') cfg.cacheTtlSeconds = Math.max(30, Math.min(900, body.cacheTtlSeconds));
    saveConfig(cfg);
    invalidateCache();
    return sendJson(res, 200, { ok: true, config: cfg });
  }

  return sendJson(res, 404, { error: `Unknown API route ${m} ${p}` });
}

async function handleRequest(req, res) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (err) {
      console.error('[api error]', err);
      sendJson(res, err.status || 500, { error: err.message || 'Internal server error' });
    }
    return;
  }
  serveStatic(url.pathname, res);
}

for (const host of BIND_HOSTS) {
  const server = http.createServer(handleRequest);
  server.listen(PORT, host, () => {
    console.log(`workspace server listening on http://${host}:${PORT}`);
  });
}
