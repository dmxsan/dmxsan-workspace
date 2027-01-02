import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { descriptionToMarkdown, markdownToHtml, splitChecklistFromMarkdown } from '../server/github.mjs';

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => {
    const url = new globalThis.URL(route.request().url());
    if (url.origin !== 'https://app.test') return route.abort();
    const file = join('dist', url.pathname, url.pathname.endsWith('/') ? 'index.html' : '');
    return existsSync(file) ? route.fulfill({ path: file }) : route.fulfill({ status: 404 });
  });
});

test('reject an empty title and save one task in the selected project', async ({ page }) => {
  const project = { id: 'demo', status: 'active', icon: 'folder', key: 'DEM', name: 'Field survey', members: ['m1'], c: '#123456' };
  await page.route('**/api/workspace*', route =>
    route.fulfill({
      json: { projects: [project], projOrder: [project.id], tasks: [] },
    }),
  );
  await page.goto('https://app.test/');
  await page.getByText(project.name, { exact: true }).first().click();
  await page.keyboard.press('n');
  await page.locator('#f-submit').click();
  await expect(page.locator('#f-title')).toHaveAttribute('aria-invalid', 'true');
  const title = 'Check the survey grid';
  await page.locator('#f-title').fill(title);
  await page.locator('#f-submit').click();
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved = JSON.parse(globalThis.localStorage.getItem('gr8r.v2'));
        return saved?.data.tasks.map(task => [task.project, task.title]);
      }),
    )
    .toEqual([[project.id, title]]);
  await page.reload();
  await expect(page.getByText(title, { exact: true })).toHaveCount(1);
});

test('keep the sidebar project order after a reload', async ({ page }) => {
  const projects = ['north', 'south', 'west'].map(id => ({ id, status: 'active', icon: 'folder', key: id, name: id, members: ['m1'], c: '#123456' }));
  let projOrder = projects.map(project => project.id);
  await page.route('**/api/workspace*', route => route.fulfill({ json: { projects, projOrder, tasks: [] } }));
  await page.route('**/api/meta/order', route => {
    ({ projOrder } = route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  const sidebar = page.locator('#side-projects [data-drag-proj] > .trunc');
  await page.goto('https://app.test/');
  await expect(sidebar).toHaveText(['north', 'south', 'west']);
  await sidebar.nth(0).dragTo(sidebar.nth(2), { targetPosition: { x: 5, y: 15 } });
  await expect(sidebar).toHaveText(['south', 'west', 'north']);
  await expect.poll(() => projOrder).toEqual(['south', 'west', 'north']);
  await page.reload();
  await expect(sidebar).toHaveText(['south', 'west', 'north']);
});

test('send a description only after an edit', async ({ page }) => {
  const project = { id: 'demo', status: 'active', icon: 'folder', key: 'DEM', name: 'Field survey', members: ['m1'], c: '#123456' };
  const github = { owner: 'acme', repo: 'demo', number: 1, url: 'https://github.com/acme/demo/issues/1' };
  const task = {
    id: 'gh:acme/demo#1',
    key: 'DEM-1',
    project: 'demo',
    title: 'Check the grid',
    status: 'todo',
    priority: 'none',
    desc: '<p>First</p><p>Last</p>',
    github,
  };
  const sent = [];
  await page.route('**/api/workspace*', route =>
    route.fulfill({ json: { projects: [project], projOrder: ['demo'], tasks: [{ ...task, labels: [], subtasks: [], attachments: [], deps: [] }] } }),
  );
  await page.route('**/api/issues/acme/demo/1', route => {
    sent.push(route.request().postDataJSON().descHtml);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('https://app.test/');
  await page.getByText(project.name, { exact: true }).first().click();
  await page.getByText(task.title, { exact: true }).first().click();
  const description = page.getByRole('textbox', { name: 'Description' });
  await expect(page.getByRole('link', { name: 'GitHub acme/demo#1' })).toBeVisible();
  await description.click();
  await page.locator('#d-title').click();
  await description.getByText('Last').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' line');
  await page.locator('#d-title').click();
  await expect.poll(() => sent).toEqual(['<p>First</p><p>Last line</p>']);
});

test('keep the rest of an issue body when its description is edited', () => {
  const body = "Don't break https://a.test/?x=1&y=2\n\n- top\n  - nested\n\nSteps:\n- [ ] one\n- [x] two\n\nLast";
  const html = markdownToHtml(splitChecklistFromMarkdown(body).prose);
  expect(descriptionToMarkdown(html, body)).toBe(body);
  expect(descriptionToMarkdown(html.replace('nested', 'changed'), body)).toBe(body.replace('nested', 'changed'));
  expect(descriptionToMarkdown('<p>New</p>', body)).toBe('New\n\n- [ ] one\n- [x] two');
});
