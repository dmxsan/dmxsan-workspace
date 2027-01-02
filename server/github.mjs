/* =====================================================================
   GITHUB REST API CLIENT, CACHE, AND MARKDOWN <-> TASK CONVERTERS
   ===================================================================== */
import { execFileSync } from 'node:child_process';

const API = 'https://api.github.com';
const STANDARD_LABELS = [
  ['status:backlog', '6b7280', 'Backlog column'],
  ['status:todo', '3b82f6', 'To Do column'],
  ['status:in-progress', 'f59e0b', 'In Progress column'],
  ['status:review', '8b5cf6', 'In Review column'],
  ['priority:urgent', 'ef4444', 'Urgent priority'],
  ['priority:high', 'f97316', 'High priority'],
  ['priority:medium', 'eab308', 'Medium priority'],
  ['priority:low', '6b7280', 'Low priority'],
];

let cachedToken = process.env.GITHUB_TOKEN || '';

export function getToken(forceRefresh = false) {
  if (cachedToken && !forceRefresh) return cachedToken;
  if (process.env.GITHUB_TOKEN) {
    cachedToken = process.env.GITHUB_TOKEN.trim();
    return cachedToken;
  }
  try {
    cachedToken = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 5000 }).trim();
    return cachedToken;
  } catch (err) {
    throw new Error(`Unable to resolve GitHub token via GITHUB_TOKEN or gh auth token: ${err.message}`);
  }
}

export async function ghFetch(pathname, options = {}) {
  const { method = 'GET', body, retryAuth = true } = options;
  const token = getToken(false);
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'workspace-github-sync',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && retryAuth && !process.env.GITHUB_TOKEN) {
    getToken(true);
    return ghFetch(pathname, { method, body, retryAuth: false });
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`GitHub API ${method} ${pathname} failed (${res.status}): ${text.slice(0, 240)}`);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  return res.json();
}

export function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* One or more `- [ ]` lines in a row, blank lines between them included */
const CHECKLIST = /^[^\S\n]*[-*][^\S\n]+\[[ xX]\][^\S\n]+.+(?:\n\s*[-*][^\S\n]+\[[ xX]\][^\S\n]+.+)*$/gm;

/* Parse `- [ ]` and `- [x]` task list lines from Markdown body into subtasks + clean prose.
   A `\0n\0` line in the prose marks where the nth checklist was, so that an edit can put it back. */
export function splitChecklistFromMarkdown(md = '') {
  const text = String(md || '').replace(/\r\n/g, '\n');
  const subtasks = [];
  let idx = 0;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (m) {
      subtasks.push({
        id: `sub-${idx}`,
        index: idx,
        done: m[1].toLowerCase() === 'x',
        title: m[2].trim(),
      });
      idx++;
    }
  }
  let n = 0;
  return { subtasks, prose: text.replace(CHECKLIST, () => `\0${n++}\0`).trim() };
}

export function mutateChecklistInMarkdown(md = '', op) {
  const lines = String(md || '').split(/\r?\n/);
  const out = [];
  let idx = 0;
  let handled = false;
  for (const line of lines) {
    const m = line.match(/^(\s*[-*]\s+\[)([ xX])(\]\s+)(.+)$/);
    if (m) {
      if (op.type === 'toggle' && idx === op.index) {
        out.push(`${m[1]}${op.done ? 'x' : ' '}${m[3]}${m[4]}`);
        handled = true;
      } else if (op.type === 'rename' && idx === op.index) {
        out.push(`${m[1]}${m[2]}${m[3]}${op.title}`);
        handled = true;
      } else if (op.type === 'remove' && idx === op.index) {
        handled = true;
      } else {
        out.push(line);
      }
      idx++;
    } else {
      out.push(line);
    }
  }
  if (op.type === 'add' && op.title) {
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    out.push(`- [ ] ${op.title}`);
    handled = true;
  }
  return handled ? out.join('\n').trim() : md;
}

export function markdownToHtml(md = '') {
  const trimmed = String(md || '').trim();
  if (!trimmed) return '';
  const blocks = trimmed.split(/\n{2,}/);
  const isMark = l => /^\0\d+\0$/.test(l);
  const mark = l => `<!--checklist:${l.slice(1, -1)}-->`;
  const inline = text => {
    let s = escHtml(text);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
    return s;
  };
  return blocks
    .map(b => {
      if (isMark(b)) return mark(b);
      const lines = b.split('\n');
      if (lines.every(l => isMark(l) || /^\s*[-*]\s+/.test(l))) {
        const item = l => {
          const [bullet] = l.match(/^\s*[-*]\s+/);
          return `<li${bullet === '- ' ? '' : ` data-md="${bullet}"`}>${inline(l.slice(bullet.length))}</li>`;
        };
        return `<ul>${lines.map(l => (isMark(l) ? mark(l) : item(l))).join('')}</ul>`;
      }
      return `<p>${lines.map((l, i) => (isMark(l) ? mark(l) : inline(l) + (i < lines.length - 1 ? '<br>' : ''))).join('')}</p>`;
    })
    .join('');
}

export function htmlToMarkdown(html = '') {
  if (!html) return '';
  const decode = text => text.replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_, e) => ({ nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);
  let s = String(html);
  s = s.replace(/<!--checklist:(\d+)-->/g, '\0$1\0\n');
  s = s.replace(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, text) => (decode(text) === decode(href) ? text : `[${text}](${href})`));
  s = s.replace(/<(strong|b)>([\s\S]*?)<\/\1>/gi, '**$2**');
  s = s.replace(/<code>([\s\S]*?)<\/code>/gi, '`$1`');
  s = s.replace(/<li(?:[^>]*\bdata-md="([^"]*)")?[^>]*>([\s\S]*?)<\/li>/gi, (_, bullet = '- ', text) => `${bullet}${text}\n`);
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/?(p|div|h[1-6]|ul|ol)\b[^>]*>/gi, '\n\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/([^\n])(\0\d+\0)/g, '$1\n$2');
  return decode(s)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* Convert an edited description to Markdown. Checklists are copied from the current issue body, and any without a place left go to the end. */
export function descriptionToMarkdown(html, currentBody = '') {
  const checklists = currentBody.replace(/\r\n/g, '\n').match(CHECKLIST) || [];
  const prose = htmlToMarkdown(html).replace(/\0(\d+)\0/g, (_, n) => {
    const checklist = checklists[n] || '';
    checklists[n] = '';
    return checklist;
  });
  return [prose, ...checklists].filter(Boolean).join('\n\n').trim();
}

export function statusFromIssue(issue) {
  if (issue.state === 'closed') return 'done';
  const names = (issue.labels || []).map(l => l.name.toLowerCase());
  if (names.includes('status:review') || names.includes('in review')) return 'review';
  if (names.includes('status:in-progress') || names.includes('in progress')) return 'progress';
  if (names.includes('status:backlog') || names.includes('backlog')) return 'backlog';
  return 'todo';
}

export function priorityFromIssue(issue) {
  const names = (issue.labels || []).map(l => l.name.toLowerCase());
  if (names.includes('priority:urgent')) return 'urgent';
  if (names.includes('priority:high')) return 'high';
  if (names.includes('priority:medium')) return 'medium';
  if (names.includes('priority:low')) return 'low';
  return 'none';
}

export function visibleLabelsFromIssue(issue) {
  return (issue.labels || []).map(l => l.name).filter(n => !/^status:/i.test(n) && !/^priority:/i.test(n));
}

export function statusLabelFor(status) {
  return { backlog: 'status:backlog', todo: 'status:todo', progress: 'status:in-progress', review: 'status:review' }[status] || null;
}

export function priorityLabelFor(priority) {
  return { urgent: 'priority:urgent', high: 'priority:high', medium: 'priority:medium', low: 'priority:low' }[priority] || null;
}

export async function ensureStandardLabels(owner, repo) {
  const existing = await ghFetch(`/repos/${owner}/${repo}/labels?per_page=100`);
  const existingNames = new Set(existing.map(l => l.name.toLowerCase()));
  const created = [];
  for (const [name, color, description] of STANDARD_LABELS) {
    if (existingNames.has(name.toLowerCase())) continue;
    try {
      await ghFetch(`/repos/${owner}/${repo}/labels`, {
        method: 'POST',
        body: { name, color, description },
      });
      created.push(name);
    } catch {
      /* ignore individual label permission conflicts */
    }
  }
  return created;
}

export async function fetchRepoSnapshot(repoCfg) {
  const { owner, repo } = repoCfg;
  const [repoInfo, allItems, milestones, commits] = await Promise.all([
    ghFetch(`/repos/${owner}/${repo}`),
    ghFetch(`/repos/${owner}/${repo}/issues?state=all&per_page=100&sort=updated&direction=desc`),
    ghFetch(`/repos/${owner}/${repo}/milestones?state=all&per_page=30`).catch(() => []),
    ghFetch(`/repos/${owner}/${repo}/commits?per_page=10`).catch(() => []),
  ]);

  const prs = [];
  const issues = [];
  for (const item of allItems) {
    if (item.pull_request) prs.push(item);
    else issues.push(item);
  }
  // Keep all open issues plus the 25 most recently updated closed issues to stay light.
  const openIssues = issues.filter(i => i.state === 'open');
  const closedIssues = issues.filter(i => i.state !== 'open').slice(0, 25);

  return {
    repoCfg,
    repoInfo,
    issues: [...openIssues, ...closedIssues],
    prs,
    milestones,
    commits,
  };
}

export async function listAccessibleRepos() {
  const repos = await ghFetch('/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member');
  return repos.map(r => ({
    owner: r.owner?.login,
    repo: r.name,
    fullName: r.full_name,
    private: !!r.private,
    description: r.description || '',
    pushedAt: r.pushed_at,
    openIssuesCount: r.open_issues_count || 0,
    htmlUrl: r.html_url,
    archived: !!r.archived,
  }));
}
