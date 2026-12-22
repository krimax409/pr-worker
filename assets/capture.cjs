'use strict';
const fs = require('node:fs/promises'),
  path = require('node:path'),
  http = require('node:http'),
  { spawn } = require('node:child_process'),
  { chromium } = require('/tools/pw');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const cfg = JSON.parse(await fs.readFile('/tools/scenario.json', 'utf8')),
    root = await fs.realpath(path.join('/work', cfg.root));
  let server, child, browser;
  try {
    if (cfg.command) {
      child = spawn(cfg.command[0], cfg.command.slice(1), {
        cwd: '/work',
        stdio: 'ignore',
        env: {
          PATH: process.env.PATH,
          HOME: '/tmp',
          CI: 'true',
          NEXT_TELEMETRY_DISABLED: '1',
          CACHE_DIR: '/tmp/pr-worker-cache',
          XDG_CACHE_HOME: '/tmp/pr-worker-cache',
          CIRCLE_NODE_TOTAL: '2',
          STORYBOOK_DISABLE_TELEMETRY: '1',
          npm_config_manage_package_manager_versions: 'false',
          PORT: String(cfg.port),
          HOST: '127.0.0.1',
        },
      });
    } else {
      const mime = {
        '.html': 'text/html',
        '.css': 'text/css',
        '.js': 'application/javascript',
        '.mjs': 'application/javascript',
        '.svg': 'image/svg+xml',
        '.png': 'image/png',
        '.webp': 'image/webp',
        '.jpg': 'image/jpeg',
        '.woff2': 'font/woff2',
      };
      server = http.createServer(async (req, res) => {
        try {
          const u = new URL(req.url, 'http://127.0.0.1');
          const rel = decodeURIComponent(u.pathname);
          const file = await fs.realpath(
            path.join(root, rel.endsWith('/') ? rel + 'index.html' : rel),
          );
          if (!file.startsWith(root + path.sep)) throw Error();
          const stat = await fs.stat(file);
          if (!stat.isFile() || stat.size > 4000000) throw Error();
          res.writeHead(200, {
            'content-type': mime[path.extname(file)] || 'application/octet-stream',
            'cache-control': 'no-store',
          });
          res.end(await fs.readFile(file));
        } catch {
          res.writeHead(404).end();
        }
      });
      await new Promise((r) => server.listen(cfg.port, '127.0.0.1', r));
    }
    const origin = 'http://127.0.0.1:' + cfg.port;
    let ok = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(origin + cfg.page, { redirect: 'error' });
        await r.body?.cancel();
        if (r.ok) {
          ok = true;
          break;
        }
      } catch {}
      await sleep(250);
    }
    if (!ok) throw Error('Preview did not become ready');
    browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage'] });
    for (const [name, [width, height]] of Object.entries(cfg.viewports)) {
      const rec = cfg.motion && name === Object.keys(cfg.viewports)[0];
      const ctx = await browser.newContext({
        viewport: { width, height },
        deviceScaleFactor: 1,
        timezoneId: 'UTC',
        locale: 'en-US',
        colorScheme: 'light',
        serviceWorkers: 'block',
        recordVideo: rec
          ? { dir: '/out', size: { width: Math.min(width, 1280), height: Math.min(height, 720) } }
          : undefined,
      });
      await ctx.route('**/*', (r) =>
        new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
      );
      const page = await ctx.newPage();
      await page.clock.setFixedTime(new Date('2024-01-01T12:00:00Z'));
      let broken = false;
      page.on('pageerror', () => {
        broken = true;
      });
      const localScript = (r) =>
        r.resourceType() === 'script' && new URL(r.url()).origin === origin;
      page.on('requestfailed', (r) => {
        if (localScript(r)) broken = true;
      });
      page.on('response', (r) => {
        if (localScript(r.request()) && r.status() >= 400) broken = true;
      });
      const navigation = await page.goto(origin + cfg.page, {
        waitUntil: 'networkidle',
        timeout: 15000,
      });
      if (!navigation?.ok() || broken) throw Error('Preview entry did not render');
      await page.evaluate(() => document.fonts.ready);
      if (rec) await sleep(350);
      for (const step of cfg.scenario) {
        if (step.op === 'click') await page.locator(step.selector).click({ timeout: 4000 });
        if (step.op === 'fill')
          await page.locator(step.selector).fill(step.value ?? '', { timeout: 4000 });
        if (step.op === 'wait') await page.locator(step.selector).waitFor({ timeout: 4000 });
        if (step.op === 'screenshot')
          await page.screenshot({
            path: '/out/' + name + '-step-' + cfg.scenario.indexOf(step) + '.png',
            timeout: 7000,
          });
      }
      if (cfg.screenshots) {
        const locator = cfg.component ? page.locator(cfg.component) : null;
        const opts = { path: '/out/' + name + '.png', animations: 'disabled', timeout: 8000 };
        if (locator) await locator.screenshot(opts);
        else {
          const h = await page.evaluate(() => document.documentElement.scrollHeight);
          if (h > 10000) throw Error('Page too tall');
          await page.screenshot({ ...opts, fullPage: true });
        }
      }
      if (rec) await sleep(700);
      if (broken) throw Error('Preview page failed during interaction');
      const video = page.video();
      await ctx.close();
      if (video) await fs.rename(await video.path(), '/out/interaction.webm');
    }
  } finally {
    await browser?.close();
    child?.kill('SIGTERM');
    server?.close();
  }
})().catch(() => {
  console.error('Preview failed: check route, trusted command, selector or page readiness');
  process.exitCode = 1;
});
