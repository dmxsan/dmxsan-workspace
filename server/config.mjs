/* =====================================================================
   RUNTIME CONFIG & LOCAL METADATA (stored outside git)
   ===================================================================== */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WORKSPACE_HOME = process.env.WORKSPACE_HOME || path.join(os.homedir(), '.workspace-sync');
export const CONFIG_PATH = path.join(WORKSPACE_HOME, 'config.json');
export const META_PATH = path.join(WORKSPACE_HOME, 'meta.json');
export const ASSETS_DIR = path.join(WORKSPACE_HOME, 'assets');
export const STUDIO_PROJECTS_PATH = process.env.STUDIO_PROJECTS_PATH || '';
export const T3_DB_PATH = process.env.T3_DB_PATH || path.join(os.homedir(), '.t3', 'userdata', 'statev2.sqlite');

const COLOR_POOL = ['blue', 'teal', 'green', 'violet', 'amber', 'rose', 'indigo', 'slate'];

function ensureHome() {
  fs.mkdirSync(WORKSPACE_HOME, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(WORKSPACE_HOME, 0o700);
  } catch {
    /* ignore on filesystems without chmod */
  }
}

function writePrivateJson(filePath, data) {
  ensureHome();
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* ignore */
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function parseGitHubRemote(remoteUrl) {
  if (!remoteUrl) return null;
  const m = String(remoteUrl).match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i);
  return m ? { owner: m[1], repo: m[2] } : null;
}

function makeProjectKey(name, used) {
  const words = String(name)
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  let key =
    words.length >= 2
      ? words
          .slice(0, 3)
          .map(w => w[0])
          .join('')
          .toUpperCase()
      : String(name)
          .replace(/[^a-zA-Z0-9]/g, '')
          .slice(0, 3)
          .toUpperCase();
  if (!key) key = 'PRJ';
  let cand = key;
  let i = 2;
  while (used.has(cand)) {
    cand = `${key.slice(0, 2)}${i}`;
    i++;
  }
  used.add(cand);
  return cand;
}

function iconForRepo(name, tier) {
  const n = name.toLowerCase();
  if (n.includes('ops')) return 'globe';
  if (n.includes('studio')) return 'building-2';
  if (n.includes('lab') || n.includes('benchmark') || n.includes('validation')) return 'flask-conical';
  if (n.includes('map') || n.includes('geo') || n.includes('gis') || n.includes('atlas')) return 'map';
  if (n.includes('dev') || n.includes('frontend') || n.includes('web')) return 'code';
  if (tier === 'internal') return 'wrench';
  return 'folder-kanban';
}

function buildInitialConfig() {
  const usedKeys = new Set();
  const repos = [];
  const studio = STUDIO_PROJECTS_PATH ? readJsonSafe(STUDIO_PROJECTS_PATH, null) : null;
  const studioProjects = Array.isArray(studio?.projects) ? studio.projects : [];
  let idx = 0;
  for (const p of studioProjects) {
    if (p.enabled === false) continue;
    const gh = parseGitHubRemote(p.git_remote);
    if (!gh) continue;
    if (repos.some(r => r.owner === gh.owner && r.repo === gh.repo)) continue;
    repos.push({
      owner: gh.owner,
      repo: gh.repo,
      key: makeProjectKey(p.name || gh.repo, usedKeys),
      name: p.name || gh.repo,
      color: COLOR_POOL[idx % COLOR_POOL.length],
      icon: iconForRepo(gh.repo, p.tier),
      team: p.tier === 'internal' ? 'ops' : p.tier === 'research' ? 'research' : 'eng',
    });
    idx++;
  }
  return {
    workspace: {
      name: 'GitHub Workspace',
      owner: 'Owner',
      title: 'Maintainer',
      timezone: 'UTC',
      t3BaseUrl: '',
    },
    cacheTtlSeconds: 120,
    repos,
  };
}

export function loadConfig() {
  const existing = readJsonSafe(CONFIG_PATH, null);
  if (existing && Array.isArray(existing.repos)) return existing;
  const initial = buildInitialConfig();
  writePrivateJson(CONFIG_PATH, initial);
  return initial;
}

export function saveConfig(cfg) {
  writePrivateJson(CONFIG_PATH, cfg);
  return cfg;
}

export function loadMeta() {
  const m = readJsonSafe(META_PATH, null);
  if (m && typeof m === 'object') {
    return {
      tasks: m.tasks || {},
      projects: m.projects || {},
      archivedTasks: m.archivedTasks || {},
      files: Array.isArray(m.files) ? m.files : [],
      projOrder: Array.isArray(m.projOrder) ? m.projOrder : [],
    };
  }
  return { tasks: {}, projects: {}, archivedTasks: {}, files: [], projOrder: [] };
}

export function saveMeta(meta) {
  writePrivateJson(META_PATH, meta);
  return meta;
}

export function findLocalAsset(stem) {
  for (const ext of ['.svg', '.webp', '.png', '.jpg', '.jpeg']) {
    const p = path.join(ASSETS_DIR, stem + ext);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function loadStudioEnrichment() {
  const studio = STUDIO_PROJECTS_PATH ? readJsonSafe(STUDIO_PROJECTS_PATH, null) : null;
  const byRepo = new Map();
  for (const p of studio?.projects || []) {
    const gh = parseGitHubRemote(p.git_remote);
    if (!gh) continue;
    byRepo.set(`${gh.owner}/${gh.repo}`.toLowerCase(), {
      repoPath: p.repo_path || null,
      liveUrl: p.url || null,
      tier: p.tier || null,
      seat: p.seat || null,
      coSeat: p.co_seat || null,
      purpose: p.purpose || null,
      stack: p.stack || null,
      targets: Array.isArray(p.targets) ? p.targets : [],
    });
  }
  return byRepo;
}

export async function loadT3ThreadsByRoot() {
  const byRoot = new Map();
  if (!fs.existsSync(T3_DB_PATH)) return byRoot;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(T3_DB_PATH, { readOnly: true });
    try {
      const projects = db.prepare('SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL').all();
      const rootByProjId = new Map();
      for (const p of projects) {
        if (p.workspace_root) rootByProjId.set(p.project_id, p.workspace_root);
      }
      const threads = db
        .prepare(
          `SELECT thread_id, project_id, title, default_provider, updated_at, payload_json
           FROM orchestration_v2_projection_threads
           WHERE deleted_at IS NULL AND archived_at IS NULL
           ORDER BY updated_at DESC
           LIMIT 300`,
        )
        .all();
      for (const t of threads) {
        if (t.thread_id.startsWith('thread:delegated-task:')) continue;
        const root = rootByProjId.get(t.project_id);
        if (!root) continue;
        const list = byRoot.get(root) || [];
        if (list.length >= 6) continue;
        list.push({
          threadId: t.thread_id,
          projectId: t.project_id,
          title: t.title || 'Untitled thread',
          updatedAt: t.updated_at,
        });
        byRoot.set(root, list);
      }
    } finally {
      db.close();
    }
  } catch {
    /* T3 SQLite unavailable or locked; safe to omit thread links */
  }
  return byRoot;
}
