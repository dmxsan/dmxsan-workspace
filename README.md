# Workspace

A calm, structured project management workspace with optional two-way GitHub Issues synchronization. Includes home dashboard, inbox, my tasks, projects with board / list / table / calendar / timeline / files views, members, teams, activity, and settings.

Forked from [Gr8r Studio](https://github.com/gr8rstudio/gr8r-studio) under the MIT License.

![Workspace home dashboard](docs/preview.png)

## Getting started

Requires Node.js 18 or newer (`.nvmrc` pins 22).

```bash
npm install
npm run dev       # http://localhost:5173 with hot reload (proxies /api to :4173)
npm run build     # production build in dist/
npm start         # serve dist/ and /api/* GitHub sync backend on 127.0.0.1:4173
npm run preview   # serve the static production build only
npm run lint      # ESLint
npm run format    # Prettier
```

## GitHub sync server

`server/` provides a zero-dependency Node HTTP server (`node server/index.mjs`) that serves `dist/` and exposes `/api/*` routes for two-way GitHub Issues sync:

- **Authentication:** Uses `GITHUB_TOKEN` or the local `gh auth token` CLI session.
- **Runtime configuration:** Stored outside git in `WORKSPACE_HOME` (defaults to `~/.workspace-sync`) with `config.json`, `meta.json` (UI-only fields like start dates, estimates, and order), and optional `assets/` (`logo.*`, `avatar.*`).
- **Environment variables:**
  - `PORT` (default `4173`)
  - `BIND_HOSTS` (comma-separated bind hosts, default `127.0.0.1`)
  - `WORKSPACE_HOME` (config and metadata directory, default `~/.workspace-sync`)
  - `T3_DB_PATH` / `STUDIO_PROJECTS_PATH` (optional local integration paths)
- **Label mapping:** Board columns map to `status:backlog`, `status:todo`, `status:in-progress`, `status:review`, and GitHub issue closed state (`Done`). Priorities map to `priority:*` labels, and subtasks map to `- [ ]` Markdown checklists in issue bodies.

Without the backend running, the frontend runs standalone using browser `localStorage`.

## Project structure

```
index.html              HTML entry; loads src/main.js
public/favicon.svg      default workspace icon
vite.config.js          Vite config, including the Lucide icon-subset plugin and /api proxy
eslint.config.js        lint rules (ESLint flat config); formatting by Prettier (.prettierrc.json)
.github/workflows/      CI: lint, format check, build
docs/preview.png        README screenshot
server/
  index.mjs             HTTP server for static dist/ and /api/* GitHub sync endpoints
  github.mjs            GitHub REST API client and Markdown checklist converters
  config.mjs            runtime config, local metadata, and optional local asset helpers
src/
  main.js               entry: imports styles and modules, then boots the app
  styles/               tokens, base, components, shell, panels, overlays, views, pages
  core/                 utilities, constants, icons, store, API client, theme
  data/seed.js          generic empty starter data for standalone mode
  ui/                   shared render helpers, toasts, select dropdown
  shell/                render loop and router, sidebar/topbar layout, skeletons, view engine
  components/           task list renderer
  pages/                one module per route
  views/                project views: board, table, calendar, timeline, files, overview
  overlays/             task drawer, modals, popovers, context menu, command palette
  features/             teams, subtasks, archive
  actions/              user actions, GitHub sync handlers, event wiring, keyboard, drag and drop
```

## Continuous integration

Every push and pull request runs lint, the format check, and a production build (`.github/workflows/ci.yml`).

## License

[MIT](LICENSE) © 2026 Gr8r Studio

## Create a task in a local project

Load a sample project and reject a blank task name. Create one named task and confirm that it stays in that project after reload. The test intercepts the Workspace API and cannot create a GitHub issue.

Use Node.js 22.22.1 or later and npm 10.8.2 or later in a disposable checkout. Run from the repository root.

```sh
npm ci
npx playwright install chromium --only-shell
npm run build
npx playwright test tests/workflow.spec.mjs
```

Playwright uses local files in a fresh Chromium context and blocks external requests. A failure identifies the action or assertion in the terminal. Inspect the page snapshot in `test-results/` when available. Count skipped tests separately.
