import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { startDesk } from '../origin/server.mjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const chrome = [
  process.env.DESK_BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
].find(path => path && existsSync(path));
assert.ok(chrome, 'Set DESK_BROWSER to a local Chrome or Edge executable');

async function until(read, label, ms = 12000) {
  const deadline = Date.now() + ms;
  let issue;
  do {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      issue = error;
    }
    await wait(75);
  } while (Date.now() < deadline);
  throw new Error('Timed out: ' + label, { cause: issue });
}

function openProtocol(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const outstanding = new Map();
    const observed = new Map();
    let id = 0;
    socket.addEventListener('error', reject, { once: true });
    socket.addEventListener('message', event => {
      const update = JSON.parse(event.data);
      if (update.method) {
        observed.get(update.method)?.(update.params);
        return;
      }
      const request = outstanding.get(update.id);
      if (!request) return;
      outstanding.delete(update.id);
      clearTimeout(request.timer);
      if (update.error) request.reject(new Error(JSON.stringify(update.error)));
      else request.resolve(update.result);
    });
    socket.addEventListener('close', () => {
      for (const request of outstanding.values()) {
        clearTimeout(request.timer);
        request.reject(new Error('Chromium connection closed'));
      }
      outstanding.clear();
    });
    socket.addEventListener('open', () => resolve({
      close: () => socket.close(),
      observe: (method, listener) => observed.set(method, listener),
      send(method, params = {}) {
        return new Promise((resolve, reject) => {
          const key = ++id;
          const timer = setTimeout(() => {
            outstanding.delete(key);
            reject(new Error('Protocol timeout: ' + method));
          }, 12000);
          outstanding.set(key, { resolve, reject, timer });
          socket.send(JSON.stringify({ id: key, method, params }));
        });
      }
    }), { once: true });
  });
}

const temporary = await mkdtemp(join(source, '.browser-'));
let child;
let protocol;
let desk;
let log = '';
try {
  desk = await startDesk();
  child = spawn(chrome, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + temporary,
    '--no-first-run',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--no-proxy-server',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  child.stderr.on('data', buffer => { log = (log + String(buffer)).slice(-4000); });
  const port = await until(
    async () => (await readFile(join(temporary, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0],
    'Chromium listening'
  );
  const base = 'http://127.0.0.1:' + port;
  const version = await (await fetch(base + '/json/version')).json();
  const targets = await (await fetch(base + '/json/list')).json();
  protocol = await openProtocol(targets.find(item => item.type === 'page').webSocketDebuggerUrl);
  const send = (method, params) => protocol.send(method, params);
  let slowRequest = null;
  await send('Network.enable');
  protocol.observe('Network.requestWillBeSent', event => {
    if (event.request.url.startsWith(desk.url + '/plates/') && event.request.url.includes('line=radio')) {
      slowRequest ??= event.request.url;
    }
  });

  async function evaluate(fn, ...args) {
    const expression = '(' + fn.toString() + ')(...' + JSON.stringify(args) + ')';
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }

  async function navigate(dpr) {
    await send('Emulation.setDeviceMetricsOverride', { width: 1260, height: 940, deviceScaleFactor: dpr, mobile: false });
    await send('Page.navigate', { url: desk.url });
    await until(() => evaluate(() => !!document.querySelector('form.settings')), 'desk startup');
  }

  async function start(line, width = 300, parallel = 2, spread = 'feature') {
    return evaluate((lineName, width, parallel, spread) => {
      performance.clearResourceTimings();
      const form = document.querySelector('form.settings');
      form.elements.line.value = lineName;
      form.elements.width.value = String(width);
      form.elements.parallel.value = String(parallel);
      form.elements.spread.value = spread;
      form.requestSubmit();
    }, line, width, parallel, spread);
  }

  async function readRun(line = 'clear') {
    await until(() => evaluate(() => !!document.querySelector('.waterfall')
      && document.querySelector('.settings button.quiet').disabled), 'finished report');
    const page = await evaluate(line => {
      const rows = performance.getEntriesByType('resource')
        .filter(row => {
          const url = new URL(row.name);
          return url.pathname.startsWith('/plates/') && url.searchParams.get('line') === line;
        })
        .map(row => row.toJSON());
      const slots = Array.from(document.querySelectorAll('.spread figure')).map(view => {
        const canvas = view.querySelector('canvas');
        const pixel = Array.from(canvas.getContext('2d').getImageData(12, 12, 1, 1).data);
        return { width: canvas.width, height: canvas.height, pixel, caption: view.textContent };
      });
      const eventsTable = Array.from(document.querySelectorAll('#results details'))
        .find(details => details.querySelector('summary').textContent === '提交时序');
      const events = Array.from(eventsTable.querySelectorAll('tbody tr'),
        row => Array.from(row.cells, cell => cell.textContent));
      const decode = Array.from(document.querySelectorAll('#results details'))
        .find(details => details.querySelector('summary').textContent === '原生候选与解码');
      return {
        dpr: devicePixelRatio,
        state: document.getElementById('run-state').textContent,
        save: !document.getElementById('proof').disabled,
        metrics: Array.from(document.querySelectorAll('#results .metric-value'), node => node.textContent),
        rows, slots, events,
        decode: Array.from(decode.querySelectorAll('tbody tr'),
          row => Array.from(row.cells, cell => cell.textContent))
      };
    }, line);
    const current = page.rows.at(-1);
    assert.ok(current, 'at least one measured PNG transfer');
    const run = new URL(current.name).searchParams.get('run');
    const receipts = await (await fetch(desk.url + '/api/receipts?run=' + run)).json();
    return { ...page, receipts, run };
  }

  async function sharingViewSnapshot() {
    return evaluate(() => {
      const panel = Array.from(document.querySelectorAll('#results details'))
        .find(details => details.querySelector('summary').textContent === '共享取图与解码');
      const readTable = title => {
        const details = Array.from(document.querySelectorAll('#results details'))
          .find(item => item.querySelector('summary').textContent === title);
        return details ? Array.from(details.querySelectorAll('tbody tr'),
          row => Array.from(row.cells, cell => cell.textContent)) : [];
      };
      return {
        panelOpen: Boolean(panel?.open),
        sharingRows: panel ? Array.from(panel.querySelectorAll('tbody tr'),
          row => Array.from(row.cells, cell => cell.textContent)) : [],
        metrics: Array.from(document.querySelectorAll('#results .metric')).map(card => ({
          label: card.querySelector('.metric-label')?.textContent ?? '',
          value: card.querySelector('.metric-value')?.textContent ?? ''
        })),
        decodeRows: readTable('原生候选与解码'),
        transferRows: readTable('浏览器资源与回环交付')
      };
    });
  }

  async function waitForProofFile(runId) {
    const name = 'image-proof-' + runId + '.png';
    return until(async () => {
      const files = await readdir(temporary);
      if (!files.includes(name)) return null;
      return readFile(join(temporary, name));
    }, 'proof PNG ' + name);
  }

  const evidence = { browser: version.Browser, userAgent: version['User-Agent'], executable: chrome, cases: {} };
  await navigate(1);
  await start('clear');
  const clear = await readRun();
  assert.ok(clear.save);
  assert.ok(clear.rows.some(row => row.transferSize > 0 && row.encodedBodySize > 0));
  assert.ok(clear.events.findIndex(row => row[2] === 'decoded') < clear.events.findIndex(row => row[2] === 'printed'));
  assert.ok(clear.events.findIndex(row => row[2] === 'frame') > clear.events.findLastIndex(row => row[2] === 'printed' && ['lead','inset'].includes(row[1])));
  assert.ok(clear.slots.every(slot => slot.pixel[3] === 255 && /w$/.test(slot.caption)));
  assert.ok(clear.decode.some(row => row[0] === 'lead' && row[1] === 'srcset' && row[6] === 'decoded'));
  evidence.cases.clearDpr1 = clear;

  const over = process.argv.indexOf('--evidence');
  if (over >= 0) {
    const capture = await send('Page.captureScreenshot', { format: 'png' });
    const screenshot = resolve(process.argv[over + 1], '..', 'browser-desk.png');
    await writeFile(screenshot, Buffer.from(capture.data, 'base64'));
  }
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: temporary });
  await evaluate(() => document.getElementById('proof').click());
  const proof = await until(async () => {
    const files = await import('node:fs/promises').then(api => api.readdir(temporary));
    const file = files.find(name => /^image-proof-.*\.png$/.test(name));
    return file && readFile(join(temporary, file));
  }, 'completed proof PNG');
  assert.equal(proof.readUInt32BE(16), clear.slots[0].width);
  assert.ok(proof.readUInt32BE(20) > clear.slots[0].height);
  evidence.proof = { width: proof.readUInt32BE(16), height: proof.readUInt32BE(20), bytes: proof.length };
  if (over >= 0) await writeFile(resolve(process.argv[over + 1], '..', 'sample-proof.png'), proof);

  await navigate(2);
  await start('clear');
  const density = await readRun();
  const leadWidth = sample => Number(sample.slots[0].caption.match(/(\d+)w$/)[1]);
  assert.ok(leadWidth(density) > leadWidth(clear));
  assert.equal(density.slots[0].width, 2 * clear.slots[0].width);
  evidence.cases.clearDpr2 = density;

  await start('shelf');
  const rescue = await readRun('shelf');
  assert.ok(rescue.save);
  assert.equal(leadWidth(rescue), 192);
  assert.ok(rescue.receipts.some(row => row.slot === 'lead' && row.status === 404));
  assert.ok(rescue.receipts.some(row => row.slot === 'lead' && row.status === 200 && Number(row.attempt) > 0));
  evidence.cases.shelf = rescue;

  await start('closed');
  const closed = await readRun('closed');
  assert.ok(!closed.save);
  assert.ok(closed.events.filter(row => row[2] === 'missing').length === 3);
  assert.ok(closed.receipts.every(row => row.status === 404));
  evidence.cases.closed = closed;

  await start('radio', 700);
  const old = await until(() => slowRequest, 'slow image request');
  const oldRun = new URL(old).searchParams.get('run');
  const cancelledUrl = desk.url + '/api/receipts?run=' + oldRun;
  await until(async () => (await (await fetch(cancelledUrl)).json())
    .some(row => row.outcome === 'writing' && row.written > 0), 'partial slow image response');
  await start('clear', 420, 1, 'strip');
  const switched = await readRun();
  assert.ok(switched.save);
  assert.ok(switched.slots[0].caption.startsWith('西幅'));
  assert.ok(switched.receipts.every(row => row.run !== oldRun));
  const cancelled = await until(async () => {
    const entries = await (await fetch(cancelledUrl)).json();
    return entries.some(row => row.outcome === 'closed' && row.written > 0) && entries;
  }, 'cancelled partial response receipt');
  evidence.cases.switched = switched;
  evidence.cases.cancelledReceipts = cancelled;

  await start('clear', 352, 2, 'proof');
  const sameScene = await readRun();
  sameScene.pixelComparison = await evaluate(() => {
    const comparison = Array.from(document.querySelectorAll('#results details'))
      .find(details => details.querySelector('summary').textContent === '同景落图对照');
    comparison.open = true;
    comparison.querySelector('button').click();
    return comparison.querySelector('output').textContent;
  });
  assert.ok(sameScene.save);
  assert.match(sameScene.pixelComparison, /RGB 平均差/);
  assert.ok(sameScene.slots[0].width > sameScene.slots[1].width);
  evidence.cases.sameScene = sameScene;

  // 同景校样 w700 / DPR2：full(700px) 与 detail(346px) 的浏览器首选都落在
  // estuary-960（阈值 1400/692 均超过 640），必须只取一次、只解一次；
  // 两格仍按各自比例裁切，画板与保存的 PNG 都包含整幅和同景小样。
  // 第三格 key 同为 346px 但属于 mesa 场景，选 mesa-960，路径不同故不参与共享。
  await start('clear', 700, 2, 'proof');
  const sharedClear = await readRun('clear');
  assert.ok(sharedClear.save, 'shared clear proof can save PNG');
  assert.equal(sharedClear.slots.length, 3, 'proof spread mounts full/detail/key figures');
  const [sharedFull, sharedDetail, sharedKey] = sharedClear.slots;
  assert.match(sharedFull.caption, /整幅 · 潮汐河口 \/ 960w$/);
  assert.match(sharedDetail.caption, /同景小样 · 潮汐河口 \/ 960w$/);
  assert.match(sharedKey.caption, /参照图 · 沉积台地 \/ 960w$/);
  assert.deepEqual([sharedFull.width, sharedFull.height], [1400, 756]);
  assert.deepEqual([sharedDetail.width, sharedDetail.height], [692, 576]);
  assert.deepEqual([sharedKey.width, sharedKey.height], [692, 576]);
  assert.ok([sharedFull, sharedDetail, sharedKey].every(figure => figure.pixel[3] === 255),
    'every proof cell canvas is fully painted');

  const shared960Rows = sharedClear.rows.filter(
    row => new URL(row.name).pathname === '/plates/estuary-960.png');
  assert.equal(shared960Rows.length, 1, 'exactly one physical estuary-960 resource timing row');
  const sharedUrl = new URL(shared960Rows[0].name);
  assert.equal(sharedUrl.searchParams.get('slot'), 'shared-estuary-960');
  assert.equal(sharedUrl.searchParams.get('try'), '0');
  const sharedRun = sharedUrl.searchParams.get('run');
  const clearRunReceipts = sharedClear.receipts.filter(row => row.run === sharedRun);
  const sharedReceipts = clearRunReceipts.filter(row => row.slot === 'shared-estuary-960');
  assert.equal(sharedReceipts.length, 1, 'one journal receipt for the shared candidate');
  assert.equal(sharedReceipts[0].status, 200);
  assert.ok(clearRunReceipts.some(row =>
    row.slot === 'key' && row.path === '/plates/mesa-960.png' && row.status === 200),
    'the different-scene reference cell keeps its own scene candidate');
  assert.ok(!clearRunReceipts.some(row => row.slot === 'full' || row.slot === 'detail'),
    'successful shared candidate must not emit per-cell requests');

  const sharedClearUI = await sharingViewSnapshot();
  assert.ok(sharedClearUI.panelOpen, 'sharing panel is rendered and expanded');
  const sharingRow = sharedClearUI.sharingRows.find(cells => cells[0] === 'estuary-960.png');
  assert.ok(sharingRow, 'sharing table lists the common candidate');
  assert.equal(sharingRow[1], 'full + detail');
  assert.match(sharingRow[2], /一次取图并解码/);
  assert.ok(sharedClearUI.metrics.some(card => card.label === '共享少传' && /B|KiB|MiB/.test(card.value)),
    'run metrics expose avoided transfer');
  assert.ok(sharedClearUI.decodeRows.some(cells =>
    cells[0] === 'full+detail' && cells[1] === 'srcset · 共享' && cells[6] === 'decoded'),
    'decode table attributes the single shared decode to both cells');
  assert.ok(sharedClearUI.transferRows.some(cells =>
    cells[0] === 'full+detail 共享' && cells[1] === 'estuary-960.png'),
    'transfer table labels the single shared delivery');
  evidence.cases.sharedClear700 = { ...sharedClear, ui: sharedClearUI };

  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: temporary });
  await evaluate(() => document.getElementById('proof').click());
  const sharedProofPng = await waitForProofFile(sharedRun);
  assert.equal(sharedProofPng.readUInt32BE(16), 1400, 'shared proof PNG width covers both cuts');
  assert.equal(sharedProofPng.readUInt32BE(20), 1348, 'shared proof PNG height covers full + detail rows');
  evidence.sharedProof = { width: 1400, height: 1348, bytes: sharedProofPng.length };

  // 同一共同候选在 shelf 线路上 960 档 404：共享请求只失败记录一次，
  // 随后 full 与 detail 各自按自身 target 走 640→384→192 后备链并正常落图。
  await start('shelf', 700, 2, 'proof');
  const sharedShelf = await readRun('shelf');
  assert.ok(sharedShelf.save, 'shelf proof still saves after per-cell fallbacks');
  const [shelfFull, shelfDetail, shelfKey] = sharedShelf.slots;
  assert.match(shelfFull.caption, /整幅 · 潮汐河口 \/ 192w$/);
  assert.match(shelfDetail.caption, /同景小样 · 潮汐河口 \/ 192w$/);
  assert.match(shelfKey.caption, /参照图 · 沉积台地 \/ 960w$/);
  assert.deepEqual([shelfKey.width, shelfKey.height], [692, 576]);
  assert.ok([shelfFull, shelfDetail, shelfKey].every(figure => figure.pixel[3] === 255),
    'fallback cells are fully painted');

  const shelfReceipts = sharedShelf.receipts;
  const receiptsFor = (slot, path, status) =>
    shelfReceipts.filter(row => row.slot === slot && row.path === path && row.status === status);
  assert.equal(receiptsFor('shared-estuary-960', '/plates/estuary-960.png', 404).length, 1,
    'shared common candidate fails exactly once');
  for (const slot of ['full', 'detail']) {
    assert.equal(receiptsFor(slot, '/plates/estuary-640.png', 404).length, 1, slot + ' tries 640');
    assert.equal(receiptsFor(slot, '/plates/estuary-384.png', 404).length, 1, slot + ' tries 384');
    const landed = receiptsFor(slot, '/plates/estuary-192.png', 200);
    assert.equal(landed.length, 1, slot + ' lands on its own 192 fallback');
    assert.equal(Number(landed[0].attempt), 3, slot + ' fallback attempt ticket numbering');
  }
  assert.ok(shelfReceipts.some(row =>
    row.slot === 'key' && row.path === '/plates/mesa-960.png' && row.status === 200),
    'reference cell on another scene is unaffected by the estuary shelf');
  const estuaryResourceRows = sharedShelf.rows.filter(
    row => new URL(row.name).pathname.startsWith('/plates/estuary-'));
  assert.equal(estuaryResourceRows.length, 7, 'one shared 960 plus three rescues per cell');

  const shelfUI = await sharingViewSnapshot();
  assert.ok(shelfUI.panelOpen);
  const shelfSharingRow = shelfUI.sharingRows.find(cells => cells[0] === 'estuary-960.png');
  assert.ok(shelfSharingRow, 'sharing panel records the failed common candidate');
  assert.equal(shelfSharingRow[1], 'full + detail');
  assert.match(shelfSharingRow[2], /共同候选未取得/);
  assert.ok(shelfUI.decodeRows.some(cells =>
    cells[0] === 'full+detail' && cells[1] === 'srcset · 共享' && cells[6] === 'unavailable'),
    'one shared failure row attributed to both cells');
  assert.ok(shelfUI.decodeRows.some(cells =>
    cells[0] === 'full' && cells[2] === 'estuary-192.png' && cells[6] === 'decoded'),
    'full has its own decoded fallback row');
  assert.ok(shelfUI.decodeRows.some(cells =>
    cells[0] === 'detail' && cells[2] === 'estuary-192.png' && cells[6] === 'decoded'),
    'detail has its own decoded fallback row');
  evidence.cases.sharedShelf700 = { ...sharedShelf, ui: shelfUI };

  await evaluate(() => document.getElementById('proof').click());
  const shelfProofPng = await waitForProofFile(sharedShelf.run);
  assert.equal(shelfProofPng.readUInt32BE(16), 1400);
  assert.equal(shelfProofPng.readUInt32BE(20), 1348, 'fallback proof PNG still contains both cells');
  evidence.shelfProof = { width: 1400, height: 1348, bytes: shelfProofPng.length };

  if (over >= 0) {
    await writeFile(resolve(process.argv[over + 1]), JSON.stringify(evidence, null, 2) + '\n');
  }
  console.log('Chromium', evidence.browser, 'passed 9 runs: original 6 scenarios plus shared-candidate proof (clear + shelf fallback), partial cancellation and PNG downloads');
} catch (error) {
  if (log) console.error(log);
  throw error;
} finally {
  protocol?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await Promise.race([exited, wait(1500)]);
  }
  await desk?.close();
  await rm(temporary, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
