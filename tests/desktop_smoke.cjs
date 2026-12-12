// Local rendering only. No real engine, user configuration or network requests.
const path = require('node:path'),
  assert = require('node:assert/strict');
const { chromium } = require(process.env.PW || 'playwright-core');
(async () => {
  const browser = await chromium.launch(
    process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'msedge' },
  );
  try {
    const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.route('http://localhost/**', (route) => {
      const name = new URL(route.request().url()).pathname.slice(1) || 'index.html';
      return route.fulfill({
        path: path.resolve('desktop', name),
        contentType: name.endsWith('js')
          ? 'text/javascript'
          : name.endsWith('css')
            ? 'text/css'
            : 'text/html',
      });
    });
    await page.addInitScript(() => {
      window.mutations = 0;
      new MutationObserver((records) => {
        for (const r of records) if (r.target.id === 'zones') mutations++;
      }).observe(document, { subtree: true, childList: true });
    });
    await page.goto('http://localhost/?demo');
    await page.waitForSelector('.network-option');
    const start = await page.evaluate(() => mutations);
    await page.click('[data-tab="conditions"]');
    const tabChanges = await page.evaluate((s) => mutations - s, start);
    console.log({ tabChanges, errors });
    await page.click('[data-tab="wifi"]');

    await page.setViewportSize({ width: 620, height: 520 });
    await page.click('[data-tab="conditions"]');
    await page.fill('[data-field=Name]', 'Work'.repeat(90));
    await page.click('[data-tab="wifi"]');
    console.log(
      'narrow',
      await page.evaluate(() => [
        document.querySelector('.topbar').offsetHeight,
        document.querySelector('#workspace').clientHeight,
        document.querySelector('#workspace').scrollWidth,
      ]),
    );
    assert.ok(
      await page.evaluate(
        () => workspace.scrollWidth <= workspace.clientWidth && workspace.clientHeight > 250,
      ),
    );
    assert.equal(tabChanges, 0);
    for (const width of [1180, 800, 620, 420]) {
      await page.setViewportSize({ width, height: width > 700 ? 820 : 520 });
      for (const tab of ['conditions', 'watch', 'actions', 'wifi', '#settings', '#logs']) {
        await page.click(tab.startsWith('#') ? tab : '[data-tab="' + tab + '"]');
        const dims = await page.evaluate(() => [
          workspace.clientWidth,
          workspace.scrollWidth,
          document.documentElement.scrollWidth,
          innerWidth,
        ]);
        assert.ok(dims[0] >= dims[1] && dims[2] <= dims[3], tab + ' ' + dims);
      }
      await page.locator('[data-zone]').first().click();
    }
    await page.setViewportSize({ width: 620, height: 520 });
    await page.click('[data-tab="watch"]');
    await page.click('[data-action=new-watch]');
    await page.click('[data-tab="wifi"]');
    await page.click('#save');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.field), 'LaunchTarget');
    await page.fill('[data-field=LaunchTarget]', 'test.exe');
    await page.fill('[data-field=ProcessName]', 'test');
    await page.selectOption('[data-field=IntervalUnit]', 'Hours');
    await page.fill('[data-field=IntervalValue]', '169');
    await page.click('#settings');
    await page.click('#save');
    assert.equal(await page.evaluate(() => document.activeElement.dataset.field), 'IntervalValue');
    await page.fill('[data-field=IntervalValue]', '168');
    await page.click('#save');
    await page.waitForSelector('#dirty-dot.neutral');
    await page.click('[data-delete-watch]');
    await page.click('#save');
    await page.click('[data-quick="30"]');
    await page.click('[data-quick=resume]');
    await page.click('[data-tab=conditions]');
    await page.fill('[data-field=Name]', 'edited');
    await page.click('#reload');
    await page.keyboard.press('Escape');
    assert.equal(await page.inputValue('[data-field=Name]'), 'edited');
    await page.click('#reload');
    await page.click('#confirm [value=ok]');
    await page.waitForFunction(() => document.querySelector('[data-field=Name]').value !== 'edited');
    await page.click('[data-tab=actions]');
    await page.click('[data-action=apps]');
    await page.locator('#app-results button').first().click();
    assert.equal(await page.inputValue('[data-field=AppLaunches]'), 'notepad.exe');
    console.log('PASS: tabs, overflow, validation focus, save, pause, cancel, reload, app picker');
    const mock = await page.evaluate(async () => structuredClone((await import('./demo.mjs')).demoConfig));
    await page.addInitScript((cfg) => {
      let rev = 0;
      window.__TAURI__ = {
        core: {
          invoke: async (op, args) => {
            if (op === 'read_status') return { Decisions: null };
            const { Operation, Config, Query } = args.request;
            if (Operation === 'load') return { Config: structuredClone(cfg), Revision: String(rev) };
            if (Operation === 'save') {
              window.writes = (window.writes || 0) + 1;
              await new Promise((res) => (window.completeSave = res));
              return { Config, Revision: String(++rev) };
            }
            if (Operation === 'apps') {
              if (!Query) await new Promise((res) => (window.finishSlow = res));
              return [{ Name: Query || 'old', Target: 'app.exe', Source: 'Windows' }];
            }
            throw Error(Operation);
          },
        },
      };
    }, mock);
    await page.goto('http://localhost/');
    await page.click('[data-tab=conditions]');
    await page.fill('[data-field=Name]', 'save first');
    await page.click('#save');
    assert.ok(await page.isDisabled('#save'));
    await page.fill('[data-field=Name]', 'edited while saving');
    await page.keyboard.press('Control+s');
    assert.equal(await page.evaluate(() => writes), 1);
    await page.evaluate(() => completeSave());
    await page.waitForSelector('#save:enabled');
    assert.equal(await page.inputValue('[data-field=Name]'), 'edited while saving');
    await page.waitForSelector('#dirty-dot.warning');
    await page.click('[data-tab=actions]');
    await page.click('[data-action=apps]');
    await page.waitForFunction(() => !!window.finishSlow);
    await page.fill('#app-query', 'new');
    await page.waitForSelector('#app-results button');
    await page.evaluate(async () => {
      finishSlow();
      await new Promise(requestAnimationFrame);
    });
    assert.match(await page.textContent('#app-results'), /^new/);
    console.log('PASS: read status, save concurrency, stale app query');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
