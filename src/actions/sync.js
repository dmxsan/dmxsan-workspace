/* =====================================================================
   GITHUB SYNC & T3 CODE INTEGRATION
   ===================================================================== */
import { $, parseRepoSlug } from '../core/utils.js';
import { api } from '../core/api.js';
import { D, S, mem, proj, save, task } from '../core/store.js';
import { render } from '../shell/render.js';
import { toast } from '../ui/toast.js';
import { A, SYNC, copy } from './actions.js';

export function applyWorkspacePayload(payload) {
  const prev = D();
  const prevNotifs = prev.notifs || [];
  const prevSaved = prev.savedViews || [];
  const prevSearches = prev.recentSearches || [];
  const prevComments = prev.comments || [];

  // Preserve explicitly created local-only projects across GitHub sync refreshes.
  const localProjects = (prev.projects || []).filter(p => !p.github);
  const localProjIds = new Set(localProjects.map(p => p.id));
  const localTasks = (prev.tasks || []).filter(t => localProjIds.has(t.project));
  const localTaskIds = new Set(localTasks.map(t => t.id));
  const serverFileIds = new Set((payload.files || []).map(f => f.id));
  const localFiles = (prev.files || []).filter(f => !serverFileIds.has(f.id) && (!f.project || localProjIds.has(f.project)));
  const serverOrder = payload.projOrder || [];
  const newLocal = (prev.projOrder || []).filter(id => localProjIds.has(id) && !serverOrder.includes(id));
  const knownIds = new Set([...localProjIds, ...(payload.projects || []).map(p => p.id)]);

  // Keep any loaded GitHub comments for the currently open drawer task and local-only tasks.
  const openTid = S.ui.drawer;
  const keptComments = prevComments.filter(c => c.task === openTid || localTaskIds.has(c.task));

  S.data = {
    ...prev,
    ...payload,
    projects: [...localProjects, ...(payload.projects || [])],
    projOrder: [...newLocal, ...serverOrder.filter(id => knownIds.has(id))],
    tasks: [...(payload.tasks || []), ...localTasks],
    files: [...(payload.files || []), ...localFiles],
    notifs: prevNotifs,
    savedViews: prevSaved,
    recentSearches: prevSearches,
    comments: keptComments,
  };
  if (payload.config) {
    if (payload.config.owner) S.prefs.name = payload.config.owner;
    if (payload.config.title) S.prefs.title = payload.config.title;
    if (payload.config.timezone) S.prefs.tz = payload.config.timezone;
  }
  S.ui.sync.enabled = true;
  S.ui.sync.syncedAt = payload.syncedAt || Date.now();
  S.ui.sync.fromCache = Boolean(payload.fromCache);
  S.ui.sync.error = null;
  S.ui.sync.trackedRepos = payload.trackedRepos || [];
  S.ui.sync.config = payload.config || null;
  S.ui.sync.cacheTtlSeconds = payload.cacheTtlSeconds || 120;
  save();
  render();
}

export async function bootstrapSync(refresh = false) {
  S.ui.sync.loading = true;
  if (refresh) render();
  try {
    const payload = await api.workspace(refresh);
    applyWorkspacePayload(payload);
    if (refresh) toast('Synced with GitHub');
  } catch (err) {
    S.ui.sync.error = err.message;
    if (refresh) toast(`Sync failed: ${err.message}`, { kind: 'err' });
  } finally {
    S.ui.sync.loading = false;
    render();
  }
}

export async function loadTaskComments(t) {
  if (!S.ui.sync.enabled || !t?.github) return;
  if (S.ui.sync.loadedComments[t.id]) return;
  S.ui.sync.loadedComments[t.id] = 'loading';
  try {
    const list = await api.getComments(t.github.owner, t.github.repo, t.github.number);
    const others = D().comments.filter(c => c.task !== t.id);
    const mapped = list.map(c => {
      let by = D().me;
      const matched = D().members.find(m => m.login?.toLowerCase() === c.by?.toLowerCase() || m.name?.toLowerCase() === c.by?.toLowerCase());
      if (matched) by = matched.id;
      else if (c.by) {
        const gid = `gh:${c.by}`;
        if (!D().members.some(m => m.id === gid)) {
          D().members.push({
            id: gid,
            name: c.by,
            login: c.by,
            email: '',
            role: 'Member',
            team: 'eng',
            title: 'GitHub',
            c: '#3B82C4',
            status: 'active',
            last: 0,
            tz: '',
          });
        }
        by = gid;
      }
      return { id: c.id, task: t.id, by, at: c.at, text: c.text, html: c.html, url: c.url, re: {} };
    });
    D().comments = [...others, ...mapped];
    S.ui.sync.loadedComments[t.id] = true;
    render();
  } catch {
    delete S.ui.sync.loadedComments[t.id];
  }
}

export async function syncTaskCreate(t) {
  if (!S.ui.sync.enabled || t?._localOnly) return;
  const p = proj(t.project);
  if (!p?.github) return;
  try {
    const res = await api.createIssue({
      owner: p.github.owner,
      repo: p.github.repo,
      title: t.title,
      desc: t.desc,
      status: t.status,
      priority: t.priority,
      labels: t.labels,
      subtasks: t.subtasks,
      start: t.start,
      due: t.due,
      estimate: t.estimate,
      assignee: t.assignee || null,
      assigneeLogin: t.assignee ? mem(t.assignee)?.login || null : null,
    });
    const oldId = t.id;
    const newId = `gh:${p.github.fullName}#${res.number}`;
    t.id = newId;
    t.key = `${p.key}-${res.number}`;
    t.github = {
      owner: p.github.owner,
      repo: p.github.repo,
      number: res.number,
      url: res.url,
      state: t.status === 'done' ? 'closed' : 'open',
      commentsCount: 0,
      relatedPrs: [],
    };
    if (S.ui.drawer === oldId) S.ui.drawer = newId;
    D().files.forEach(f => {
      if (f.task === oldId) f.task = newId;
    });
    save();
    render();
    toast(`Created ${p.github.fullName}#${res.number} on GitHub`);
    return t;
  } catch (err) {
    toast(`GitHub issue create failed: ${err.message}`, { kind: 'err' });
    return null;
  }
}

export async function syncTaskPatch(t, patch) {
  if (!S.ui.sync.enabled || !t?.github) return;
  const payload = {};
  for (const k of ['title', 'status', 'priority', 'labels', 'assignee', 'start', 'due', 'estimate', 'fav', 'order', 'recur', 'archived']) {
    if (k in patch) payload[k] = patch[k];
  }
  if ('assignee' in patch) {
    payload.assigneeLogin = patch.assignee ? mem(patch.assignee)?.login || null : null;
  }
  if (!Object.keys(payload).length) return;
  try {
    await api.patchIssue(t.github.owner, t.github.repo, t.github.number, payload);
  } catch (err) {
    toast(`GitHub sync failed: ${err.message}`, { kind: 'err' });
  }
}

export async function syncChecklist(t, checklistOp) {
  if (!S.ui.sync.enabled || !t?.github) return;
  try {
    await api.patchIssue(t.github.owner, t.github.repo, t.github.number, { checklistOp });
  } catch (err) {
    toast(`GitHub checklist sync failed: ${err.message}`, { kind: 'err' });
  }
}

export async function syncDescription(t) {
  if (!S.ui.sync.enabled || !t?.github) return;
  try {
    await api.patchIssue(t.github.owner, t.github.repo, t.github.number, { descHtml: t.desc || '' });
  } catch (err) {
    toast(`GitHub description sync failed: ${err.message}`, { kind: 'err' });
  }
}

export async function syncComment(t, body) {
  if (!S.ui.sync.enabled || !t?.github || !body?.trim()) return;
  try {
    await api.postComment(t.github.owner, t.github.repo, t.github.number, body);
    S.ui.sync.loadedComments[t.id] = false;
    await loadTaskComments(t);
  } catch (err) {
    toast(`GitHub comment failed: ${err.message}`, { kind: 'err' });
  }
}

export async function syncProjectMeta(p, patch) {
  if (!S.ui.sync.enabled || !p?.github) return;
  try {
    await api.patchProjectMeta(p.github.owner, p.github.repo, patch);
  } catch (err) {
    toast(`Project sync failed: ${err.message}`, { kind: 'err' });
  }
}

export async function syncProjectOrder() {
  if (!S.ui.sync.enabled) return;
  try {
    await api.patchProjectOrder(D().projOrder);
  } catch (err) {
    toast(`Project order sync failed: ${err.message}`, { kind: 'err' });
  }
}

A.syncWorkspace = () => bootstrapSync(true);

A.copyT3Prompt = el => {
  const t = task(el.dataset.id);
  const p = t ? proj(t.project) : proj(el.dataset.pid);
  const t3Url = D().ws?.t3BaseUrl || '';
  const prompt = t?.github
    ? `Work on ${t.github.owner}/${t.github.repo}#${t.github.number}: ${t.title}\nIssue: ${t.github.url}`
    : p?.github
      ? `Check ${p.github.fullName} (${p.studio?.repoPath || ''})`
      : '';
  if (prompt) {
    copy(prompt, 'T3 Code task prompt copied');
  }
  if (t3Url) {
    window.open(t3Url, '_blank', 'noopener,noreferrer');
  }
};

A.loadGitHubRepos = async () => {
  if (!S.ui.sync.enabled) return;
  S.ui.sync.reposLoading = true;
  render();
  try {
    S.ui.sync.repos = await api.listGitHubRepos();
  } catch (err) {
    toast(`Could not list GitHub repos: ${err.message}`, { kind: 'err' });
  } finally {
    S.ui.sync.reposLoading = false;
    render();
  }
};

A.toggleTrackRepo = async el => {
  const { owner, repo, tracked, desc } = el.dataset;
  try {
    if (tracked === '1') {
      await api.untrackRepo(owner, repo);
      toast(`Untracked ${owner}/${repo}`);
    } else {
      await api.trackRepo({ owner, repo, name: repo, desc });
      toast(`Tracking ${owner}/${repo}`);
    }
    if (S.ui.sync.repos) {
      const hit = S.ui.sync.repos.find(r => r.owner === owner && r.repo === repo);
      if (hit) hit.tracked = tracked !== '1';
    }
    await bootstrapSync(true);
  } catch (err) {
    toast(`Repo update failed: ${err.message}`, { kind: 'err' });
  }
};

A.trackRepoSlug = async () => {
  const input = $('#sync-repo-slug');
  const parsed = parseRepoSlug(input?.value || '');
  if (!parsed) {
    toast('Enter a GitHub repo as owner/repo or URL', { kind: 'err' });
    input?.focus();
    return;
  }
  try {
    const res = await api.trackRepo({ owner: parsed.owner, repo: parsed.repo });
    const trackedName = res.repo ? `${res.repo.owner}/${res.repo.repo}` : `${parsed.owner}/${parsed.repo}`;
    if (input) input.value = '';
    toast(`Tracking ${trackedName}`);
    await bootstrapSync(true);
  } catch (err) {
    toast(`Could not track repo: ${err.message}`, { kind: 'err' });
  }
};

A.setupRepoLabels = async el => {
  const { owner, repo } = el.dataset;
  try {
    const res = await api.setupRepoLabels(owner, repo);
    toast(res.created.length ? `Added ${res.created.length} labels to ${owner}/${repo}` : `${owner}/${repo} already has workflow labels`);
  } catch (err) {
    toast(`Label setup failed: ${err.message}`, { kind: 'err' });
  }
};

A.saveSyncConfig = async () => {
  const name = ($('#sync-ws-name')?.value || '').trim();
  const t3BaseUrl = ($('#sync-t3-url')?.value || '').trim();
  const cacheTtlSeconds = Number($('#sync-ttl')?.value || 120);
  try {
    await api.patchConfig({
      ...(name ? { name } : {}),
      ...(t3BaseUrl ? { t3BaseUrl } : {}),
      cacheTtlSeconds,
    });
    await bootstrapSync(true);
  } catch (err) {
    toast(`Save failed: ${err.message}`, { kind: 'err' });
  }
};

SYNC.createTask = syncTaskCreate;
SYNC.patchTask = syncTaskPatch;
SYNC.checklist = syncChecklist;
SYNC.desc = syncDescription;
SYNC.comment = syncComment;
SYNC.openTask = loadTaskComments;
SYNC.projectMeta = syncProjectMeta;
SYNC.projectOrder = syncProjectOrder;
SYNC.refreshWorkspace = () => bootstrapSync(true);
SYNC.loadGitHubRepos = () => A.loadGitHubRepos();
