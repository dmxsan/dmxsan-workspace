/* ---------- backend API client ---------- */
async function apiJson(url, options = {}) {
  const { method = 'GET', body } = options;
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export const api = {
  workspace: (refresh = false) => apiJson(`/api/workspace${refresh ? '?refresh=1' : ''}`),
  listGitHubRepos: () => apiJson('/api/github/repos'),
  trackRepo: repo => apiJson('/api/repos/track', { method: 'POST', body: repo }),
  untrackRepo: (owner, repo) => apiJson('/api/repos/track', { method: 'DELETE', body: { owner, repo } }),
  setupRepoLabels: (owner, repo) => apiJson(`/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/labels`, { method: 'POST' }),
  createIssue: payload => apiJson('/api/issues', { method: 'POST', body: payload }),
  patchIssue: (owner, repo, number, payload) =>
    apiJson(`/api/issues/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`, { method: 'PATCH', body: payload }),
  getComments: (owner, repo, number) => apiJson(`/api/issues/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/comments`),
  postComment: (owner, repo, number, body) =>
    apiJson(`/api/issues/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}/comments`, { method: 'POST', body: { body } }),
  patchProjectMeta: (owner, repo, payload) => apiJson(`/api/meta/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { method: 'PATCH', body: payload }),
  patchProjectOrder: projOrder => apiJson('/api/meta/order', { method: 'PATCH', body: { projOrder } }),
  patchConfig: payload => apiJson('/api/config', { method: 'PATCH', body: payload }),
  uploadFile: async (file, { project, task } = {}) => {
    const res = await fetch('/api/files', {
      method: 'POST',
      headers: {
        'X-File-Name': encodeURIComponent(file.name),
        ...(project ? { 'X-Project-Id': encodeURIComponent(project) } : {}),
        ...(task ? { 'X-Task-Id': encodeURIComponent(task) } : {}),
      },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
    return data;
  },
  deleteFile: id => apiJson(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  renameFile: (id, name) => apiJson(`/api/files/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }),
  duplicateFile: id => apiJson(`/api/files/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }),
};
