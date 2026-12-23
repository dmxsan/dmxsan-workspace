/* ---------- generic starter seed (no private workspace data) ---------- */
import { minsAgo } from '../core/utils.js';

export const WORKSPACE = { name: 'Workspace', url: 'workspace', c: '#1D1C1A' };
export const OWNER_NAME = 'Owner';
export const OWNER_TITLE = 'Maintainer';

export function seed() {
  return {
    ws: { ...WORKSPACE },
    workspaces: [{ id: 'w1', name: WORKSPACE.name, c: WORKSPACE.c, plan: 'Local' }],
    me: 'm1',
    members: [
      {
        id: 'm1',
        name: OWNER_NAME,
        email: '',
        role: 'Owner',
        team: 'ops',
        title: OWNER_TITLE,
        c: '#5A67D8',
        status: 'active',
        last: 0,
        tz: '',
      },
    ],
    projects: [],
    tasks: [],
    comments: [],
    activity: [],
    notifs: [],
    files: [],
    events: [],
    projOrder: [],
    savedViews: [],
    recentSearches: [],
    sessions: [],
    invoices: [],
    tfa: false,
    notifPrefs: {
      email_mention: true,
      email_assign: true,
      email_digest: true,
      email_comment: false,
      push_mention: true,
      push_assign: true,
      push_comment: true,
      push_due: true,
      mention_only: false,
      mute_weekends: false,
    },
    seq: 100,
    createdAt: minsAgo(0),
  };
}
