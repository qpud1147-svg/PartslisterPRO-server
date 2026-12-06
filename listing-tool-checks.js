// QPUD Lister — Listing Tool checks (v578)
// Runs index.html in a test browser with mock data (no real eBay, no real AI) and checks that the behaviour
// built so far still works. Run before every new version:  node tests/listing-tool-checks.js index.html
// Every change to the Listing Tool adds a check here.
const { chromium } = require('playwright');
const path = require('path');
const http = require('http'), fs = require('fs');
const page_ = path.resolve(process.argv[2] || 'index.html');
// the page is served from a local test server, so the app's own AI route (/api/ai/messages) can be faked
let base = '';
const server = http.createServer((q, r) => {
  const u = decodeURIComponent(q.url.split('?')[0]);
  if (u === '/' || u === '/index.html') { r.writeHead(200, { 'Content-Type': 'text/html' }); return r.end(fs.readFileSync(page_)); }
  r.writeHead(404); r.end();
});

// Fake AI for the app's /api/ai/messages route. Works like server.js: X-AI-Use: simple -> the simple model (Haiku).
// Each check can set page.__ai = (req) => text. Every request is kept in page.__aiLog.
async function fakeAI(page) {
  page.__aiLog = [];
  await page.route('**/api/ai/messages', async route => {
    const req = route.request(), body = JSON.parse(req.postData() || '{}'), use = req.headers()['x-ai-use'];
    const model = use === 'simple' ? 'claude-haiku-5-5' : (body.model || 'claude-sonnet-5-5');
    const content = (body.messages || [])[0] ? body.messages[0].content : [];
    const entry = { use, model, images: (Array.isArray(content) ? content : []).filter(c => c.type === 'image').map(c => c.source.data),
      cached: JSON.stringify(content).includes('"cache_control"'), text: JSON.stringify(content).slice(0, 4000) };
    page.__aiLog.push(entry);
    const text = page.__ai ? page.__ai(entry) : '{}';
    route.fulfill({ status: 200, contentType: 'application/json', headers: { 'X-AI-Model': model, 'access-control-expose-headers': 'X-AI-Model' }, body: JSON.stringify({ content: [{ type: 'text', text }], usage: {} }) });
  });
}
// largest side of each base64 JPEG the page sent
const jpegSizes = (page, list) => page.evaluate(async list => Promise.all(list.map(d => new Promise(res => { const i = new Image(); i.onload = () => res(Math.max(i.width, i.height)); i.onerror = () => res(0); i.src = 'data:image/jpeg;base64,' + d; }))), list);

const checks = [];
const check = (name, fn) => checks.push({ name, fn });

// ---------- helpers that run inside the page ----------
const HELPERS = `
  window.__g = id => document.getElementById(id).value;
  window.__set = (id, v) => { document.getElementById(id).value = v; };
  window.__wait = ms => new Promise(r => setTimeout(r, ms));
  window.__teal = id => document.getElementById(id).classList.contains('scan-filled');
  window.__files = n => Array.from({ length: n }, (_, i) => new File([new Uint8Array(9)], 'p' + i + '.jpg', { type: 'image/jpeg' }));
  window.__ai = (pick) => { window.fetch = async (u, opt) => { const body = String((opt && opt.body) || ''); const t = pick(body, String(u)); return { ok: true, status: 200, json: async () => (typeof t === 'string' ? { content: [{ type: 'text', text: t }] } : t), text: async () => JSON.stringify(t) }; }; };
  window.__rightPick = name => { document.getElementById('color-swatch-btn').click(); Array.from(document.querySelectorAll('#inline-color-picker > div')).find(d => d.textContent === name || (name === 'N/A' && /n\\/?a/i.test(d.textContent + d.title))).click(); };
  window.__leftActive = () => (document.querySelector('#color-picker-wrap .color-swatch.active') || {}).title || '';
`;

// ---------- page and version ----------
check('Page loads with no errors', async (p, errs) => { if (errs.length) throw new Error(errs.join(' | ')); });
check('Version in the tab title matches the one under the logo', async p => {
  const r = await p.evaluate(() => ({ t: (document.title.match(/v\d+/) || [])[0], l: (document.querySelector('.logo-sub span') || {}).textContent }));
  if (!r.t || r.t !== (r.l || '').trim()) throw new Error(JSON.stringify(r));
});
check('Box order: Make, Model, Year Range, then Placement, Type, Color (v578)', async p => {
  const order = await p.evaluate(() => ['make', 'model', 'year-range', 'part-type', 'color'].map(id => document.getElementById(id))
    .map(e => e.compareDocumentPosition.bind(e)).length && ['make', 'model', 'year-range', 'location', 'part-type', 'color'].every((id, i, a) => !i || (document.getElementById(a[i - 1]).compareDocumentPosition(document.getElementById(id)) & 4)));
  if (!order) throw new Error('boxes out of order');
  const rows = await p.evaluate(() => ['make', 'model', 'year-range', 'location', 'part-type', 'color'].map(id => Math.round(document.getElementById(id).getBoundingClientRect().top)));
  if (!(rows[0] === rows[1] && rows[1] === rows[2] && rows[3] === rows[4] && rows[4] === rows[5] && rows[3] > rows[0])) throw new Error('not two rows of three: ' + rows);
});

check('Colors button sits on the Color box (no gap) and opens the colour list; clicking the Color box still closes the category list (v579)', async p => {
  const r = await p.evaluate(() => {
    const i = document.getElementById('color').getBoundingClientRect(), b = document.getElementById('color-swatch-btn').getBoundingClientRect();
    document.getElementById('color-swatch-btn').click(); window.__open = getComputedStyle(document.getElementById('inline-color-picker')).display !== 'none'; document.getElementById('cat-dropdown').classList.add('open'); document.getElementById('color').click();
    return { gap: Math.round(b.left - i.right), h: Math.round(b.height - i.height), open: window.__open, cat: document.getElementById('cat-dropdown').classList.contains('open') };
  });
  if (r.gap !== 0 || Math.abs(r.h) > 2 || !r.open || r.cat) throw new Error(JSON.stringify(r));
});

check('Colour button shows the palette emoji (v580)', async p => {
  const t = await p.evaluate(() => document.getElementById('color-swatch-btn').textContent.trim());
  if (t !== '\u{1F3A8}') throw new Error('button says: ' + t);
});
check('Interchange boxes reach the right edge like Placement; counters sit inside the boxes (v580)', async p => {
  const r = await p.evaluate(() => {
    const loc = document.getElementById('color').closest('.field').getBoundingClientRect().right;
    return Array.from(document.querySelectorAll('.interchange-input')).map(i => { const b = i.getBoundingClientRect(), c = i.parentElement.querySelector('.char-count').getBoundingClientRect();
      return { edge: Math.round(loc - b.right), inside: c.left >= b.left && c.right <= b.right && c.top >= b.top && c.bottom <= b.bottom }; });
  });
  if (r.some(x => Math.abs(x.edge) > 1 || !x.inside)) throw new Error(JSON.stringify(r));
});

check('AI answers with extra text after the JSON still read (scan error "non-whitespace character after JSON") (v581)', async p => {
  const r = await p.evaluate(() => {
    const raw = '{"partNumber": "84702-0R010", "note": "label says {OEM}"}\n\n{"alt": "second block"}\nNotes: done }';
    const m = raw.match(/\{[\s\S]*\}/); let before = 'ok'; try { JSON.parse(m[0]); } catch (e) { before = e.message; }
    const a = _aiJson(m[0]); return { before, pn: a.partNumber, note: a.note, plain: _aiJson('{"x":1}').x };
  });
  if (!/after JSON|Unexpected/.test(r.before) || r.pn !== '84702-0R010' || r.note !== 'label says {OEM}' || r.plain !== 1) throw new Error(JSON.stringify(r));
});

// ---------- scan (fake AI, real photos made in the page) ----------
const MAKE_PHOTOS = `window.__photos = async (n, size) => { const out = []; for (let i = 0; i < n; i++) { const c = document.createElement('canvas'); c.width = size; c.height = Math.round(size * 0.75);
  const x = c.getContext('2d'); x.fillStyle = '#' + (0x335577 + i * 0x111111 % 0xffffff).toString(16).slice(0, 6); x.fillRect(0, 0, c.width, c.height); x.fillStyle = '#fff'; x.font = (size / 6) + 'px sans-serif'; x.fillText('PHOTO ' + i, 20, size / 3);
  const b = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.8)); out.push(new File([b], 'photo' + i + '-' + size + '.jpg', { type: 'image/jpeg' })); } return out; };`;
const SORT_REPLY = '{"overview":0,"partNumber":[2,3,4,5],"sku":[3],"bin":[3],"vehicle":[4]}';
const READ_REPLY = '{"partNumber":"84702-0R010","partNumberPhotoIndex":1,"partNumberPhotos":[1],"sku":"1234","skuPhoto":2,"bin":"BF2","binPhoto":2}\n\n{"note":"second block"}';
const scanFake = e => /Only sort the photos/.test(e.text) ? SORT_REPLY : READ_REPLY;
async function scanOnce(p) {
  await p.evaluate(() => { window.__scanDone = false; const b = document.getElementById('scan-btn'); rerunOCR(); });
  await p.waitForFunction(() => !document.getElementById('scan-btn').disabled && (window._lastScanAll || []).length, null, { timeout: 20000 });
  await p.waitForTimeout(300);
}
check('Scan with 6 photos: Haiku sorts small copies (640px, cached), Sonnet reads at most 4 at 1600px (v521-548)', async p => {
  p.__ai = scanFake; await p.evaluate(MAKE_PHOTOS);
  await p.evaluate(async () => { settings.apiKey = 'x'; settings.autoScan = false; _handlePhotosNow(await __photos(6, 2000)); });
  await scanOnce(p);
  const L = p.__aiLog; if (L.length !== 2) throw new Error(L.length + ' AI calls, expected 2');
  const s0 = await jpegSizes(p, L[0].images), s1 = await jpegSizes(p, L[1].images);
  if (L[0].model !== 'claude-haiku-5-5' || L[0].images.length !== 6 || Math.max(...s0) > 640 || !L[0].cached) throw new Error('sort step: ' + JSON.stringify({ m: L[0].model, n: L[0].images.length, s0, c: L[0].cached }));
  if (!/sonnet/.test(L[1].model) || L[1].images.length !== 4 || Math.max(...s1) > 1600 || Math.max(...s1) < 1500 || !L[1].cached) throw new Error('read step: ' + JSON.stringify({ m: L[1].model, n: L[1].images.length, s1, c: L[1].cached }));
});
check('Scan fills the boxes (even with extra text after the AI answer) and colours each photo line by model (v522, v581)', async p => {
  p.__ai = scanFake; await p.evaluate(MAKE_PHOTOS);
  await p.evaluate(async () => { settings.apiKey = 'x'; settings.autoScan = false; _handlePhotosNow(await __photos(6, 2000)); });
  await scanOnce(p);
  const r = await p.evaluate(() => ({ pn: __g('part-number'), sku: __g('sku-field'), bin: __g('bin-field'), by: uploadedFiles.map(f => f._scanBy), err: document.getElementById('ai-result-box').textContent.slice(0, 120) }));
  if (r.pn.replace(/\s/g, '') !== '847020R010' || r.sku !== '1234' || r.bin !== 'BF2') throw new Error(JSON.stringify(r));
  if (r.by.join() !== 'sonnet,haiku,sonnet,sonnet,sonnet,haiku') throw new Error('photo lines: ' + r.by.join());
});
check('Second Scan on the same photos uses Opus and reads the same photos; the button shows Opus first (v522-554)', async p => {
  p.__ai = scanFake; await p.evaluate(MAKE_PHOTOS);
  await p.evaluate(async () => { settings.apiKey = 'x'; settings.autoScan = false; _handlePhotosNow(await __photos(6, 2000)); });
  await scanOnce(p);
  const tag = await p.evaluate(() => document.getElementById('scan-btn').classList.contains('opus'));
  await scanOnce(p);
  const L = p.__aiLog, last = L[L.length - 1];
  if (!tag) throw new Error('Scan button not showing Opus');
  if (L.length !== 3 || last.model !== 'claude-opus-5-5' || last.use !== 'main' || last.images.length !== 4) throw new Error(JSON.stringify(L.map(e => [e.model, e.use, e.images.length])));
  const by = await p.evaluate(() => uploadedFiles.map(f => f._scanBy).join());
  if (by !== 'opus,haiku,opus,opus,opus,haiku') throw new Error('photo lines: ' + by);
});
check('4 photos or fewer: no Haiku step, Sonnet reads them all', async p => {
  p.__ai = scanFake; await p.evaluate(MAKE_PHOTOS);
  await p.evaluate(async () => { settings.apiKey = 'x'; settings.autoScan = false; _handlePhotosNow(await __photos(3, 2000)); });
  await scanOnce(p);
  const L = p.__aiLog; if (L.length !== 1 || !/sonnet/.test(L[0].model) || L[0].images.length !== 3) throw new Error(JSON.stringify(L.map(e => [e.model, e.images.length])));
});
check('Auto-scan: runs for normal photos, waits (no AI call) when a photo is low-res (v551)', async p => {
  p.__ai = scanFake; await p.evaluate(MAKE_PHOTOS);
  await p.evaluate(async () => { settings.apiKey = 'x'; settings.autoScan = true; _handlePhotosNow(await __photos(2, 600)); });
  await p.waitForTimeout(1500); const low = p.__aiLog.length;
  await p.evaluate(async () => { trashAllPhotos(); _handlePhotosNow(await __photos(2, 2000)); });
  await p.waitForFunction(() => (window._lastScanAll || []).length, null, { timeout: 20000 });
  if (low !== 0 || p.__aiLog.length !== 1) throw new Error('low-res calls ' + low + ', normal calls ' + p.__aiLog.length);
});

check('From listings line + Use: shows only when the numbers differ, Use swaps the number sent to eBay but not the title (v565-567)', async p => {
  const r = await p.evaluate(() => {
    setMode('partnumber'); __set('part-number', '33920-66J11'); updatePartNumber(); __set('listing-title', 'Suzuki Ignition Module 33920-66J11');
    const vis = () => document.getElementById('pn-other').style.display !== 'none';
    _pnOfferListing('33920 66J11'); const same = vis();
    _pnOfferListing('33920-66J10'); const diff = vis(), line = document.getElementById('pn-other').textContent;
    pnUseOther(); const used = __g('pn-display'), title = __g('listing-title'), back = document.getElementById('pn-other').textContent;
    pnUseOther(); return { same, diff, line, used, title, back, again: __g('pn-display') };
  });
  if (r.same || !r.diff || !/From listings/.test(r.line) || r.used !== '33920-66J10' || !/66J11/.test(r.title) || !/From photo/.test(r.back) || r.again.replace(/[\s-]/g, '') !== '3392066J11') throw new Error(JSON.stringify(r));
});
check('Model colours match Anthropic usage chart (Haiku yellow, Sonnet orange, Opus teal); Fitment badge teal', async p => {
  const r = await p.evaluate(() => ({ c: AI_COLORS, html: document.documentElement.outerHTML.includes('#14b8a6') }));
  if (r.c.haiku !== '#f5c542' || r.c.sonnet !== '#f97316' || r.c.opus !== '#3ddc97' || !r.html) throw new Error(JSON.stringify(r));
});
check('Remove all closes the part number photo pop-up and forgets it (v563)', async p => {
  const r = await p.evaluate(() => {
    const f = __files(1); uploadedFiles = f; window._pnPhotoDataUrl = 'data:image/png;base64,iVBORw0KGgo='; window._pnPhotoIdx = 0;
    document.getElementById('lightbox').classList.add('open'); trashAllPhotos();
    return { open: document.getElementById('lightbox').classList.contains('open'), url: window._pnPhotoDataUrl };
  });
  if (r.open || r.url) throw new Error(JSON.stringify(r));
});
check('Title counter turns red over 80', async p => {
  const r = await p.evaluate(() => { const t = document.getElementById('listing-title'); t.value = 'x'.repeat(81); t.dispatchEvent(new Event('input', { bubbles: true })); updateTitleCount();
    const c = document.getElementById('title-chars'); return { text: c.textContent, cls: c.className }; });
  if (!/^81 \/ 80$/.test(r.text) || !/\bover\b/.test(r.cls)) throw new Error(JSON.stringify(r));
});

// ---------- colours by word (v584) ----------
// __words(id) -> "word:colour word:colour" where colour is scan / pick / plain
const WORDS = `window.__words = id => { const el = typeof id === 'string' ? document.getElementById(id) : id; _tokRender(el); const c = _tokColours(el);
  return c.parts.map((t, i) => [t, c.cols[i]]).filter(x => x[1] !== undefined).map(x => x[0] + ':' + (x[1] || 'plain')).join(' '); };`;
check('Generate: words from picked listings are lavender, the scanned part number in the title is teal, a typed word stays plain (v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    setMode('partnumber'); __set('make', 'Typed');
    const f = __files(1); uploadedFiles = f; __set('part-number', '84702-0R010'); updatePartNumber(); _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 0 }, f);
    populateFields({ title: '2013-2015 Honda Accord Side View Mirror 84702-0R010 OEM', color: 'Gray', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }); await __wait(500);
    const t = document.getElementById('listing-title'); t.value += ' Set'; t.dispatchEvent(new Event('input', { bubbles: true })); await __wait(450);
    return { title: __words('listing-title'), model: __words('model'), pnTeal: __teal('part-number'), pnLav: document.getElementById('part-number').classList.contains('pick-filled'),
      modelColour: getComputedStyle(document.getElementById('model')).color };
  });
  if (r.title !== '2013-2015:pick Honda:pick Accord:pick Side:pick View:pick Mirror:pick 84702-0R010:scan OEM:pick Set:plain') throw new Error('title: ' + r.title);
  if (r.model !== 'Accord:pick' || r.modelColour !== 'rgb(196, 181, 253)' || !r.pnTeal || r.pnLav) throw new Error(JSON.stringify(r));
});
check('Mixed box: coloured words are drawn exactly over the box, the box text is see-through, the cursor stays visible (v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    setMode('partnumber'); populateFields({ title: '2013-2015 Honda Accord Side View Mirror OEM', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }); await __wait(300);
    const t = document.getElementById('listing-title'); t.value += ' Set of 2'; t.dispatchEvent(new Event('input', { bubbles: true })); await __wait(450);
    const ov = t._tokOv, a = t.getBoundingClientRect(), b = ov ? ov.getBoundingClientRect() : {};
    const spans = ov ? Array.from(ov.querySelectorAll('span')).filter(x => x.textContent.trim()).map(x => x.textContent + ':' + getComputedStyle(x).color) : [];
    return { text: ov && ov.textContent, same: ov && ov.textContent === t.value, rect: [a.left - b.left, a.top - b.top, a.width - b.width, a.height - b.height].map(Math.round), boxColour: getComputedStyle(t).color, caret: getComputedStyle(t).caretColor, spans, pe: ov && getComputedStyle(ov).pointerEvents };
  });
  if (!r.same || r.rect.some(x => x !== 0) || r.boxColour !== 'rgba(0, 0, 0, 0)' || /rgba\(0, 0, 0, 0\)/.test(r.caret) || r.pe !== 'none') throw new Error(JSON.stringify(r));
  if (!r.spans.includes('Honda:rgb(196, 181, 253)') || r.spans.includes('Set:rgb(196, 181, 253)') || r.spans.includes('Set:rgb(20, 184, 166)')) throw new Error('word colours: ' + JSON.stringify(r.spans));
});
check('Regenerate: words from your notes are plain, the rest lavender (v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    setMode('partnumber'); settings.apiKey = 'x';
    __set('listing-title', '2013-2015 Honda Accord Side View Mirror OEM'); __set('make', 'Honda'); __set('model', 'Accord'); __set('year-range', '2013-2015');
    __set('refinement-notes', 'set of 2');
    __ai(() => JSON.stringify({ title: '2013-2015 Honda Accord Side View Mirror Set of 2 OEM', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }));
    try { await regenListing(); } catch (e) { return { err: e.message }; }
    await __wait(500); return { title: __words('listing-title') };
  });
  if (r.err || !/Set:plain of:plain 2:plain/.test(r.title) || !/Honda:pick/.test(r.title) || !/Mirror:pick/.test(r.title)) throw new Error(JSON.stringify(r));
});
check('Typing while Regenerate or the Interchange fill waits for the AI stays plain (v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    setMode('partnumber'); settings.apiKey = 'x';
    __set('listing-title', '2013-2015 Honda Accord Side View Mirror OEM'); __set('make', 'Honda'); __set('model', 'Accord'); __set('year-range', '2013-2015'); __set('refinement-notes', '');
    window.fetch = (u, opt) => new Promise(res => setTimeout(() => res({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ content: [{ type: 'text', text: String((opt && opt.body) || '').includes('BOX 3') ? 'Door Mirror' : JSON.stringify({ title: '2013-2015 Honda Accord Power Side View Mirror OEM', make: 'Honda', model: 'Accord' }) }] }) }), 400));
    const run = regenListing(); await __wait(100);
    __set('location', 'Typed Meanwhile'); document.getElementById('location').dispatchEvent(new Event('input', { bubbles: true }));
    await run; await __wait(1500);
    const b3 = document.querySelectorAll('.interchange-input')[2]; b3.value = (b3.value + ' Typed').trim(); b3.dispatchEvent(new Event('input', { bubbles: true })); await __wait(450);
    return { loc: __words('location'), title: __words('listing-title'), b3: __words(b3) };
  });
  if (/:pick/.test(r.loc) || !/Honda:pick/.test(r.title) || !/Typed:plain$/.test(r.b3)) throw new Error(JSON.stringify(r));
});
check('Interchange box 1 filled by its own AI call after Generate is lavender; the linked price (green L) is lavender (v585)', async p => {
  await p.evaluate(WORDS);
  p.__ai = e => /BOX 3/.test(e.text) ? 'Engine Computer' : /BOX 2/.test(e.text) ? 'OEM Genuine' : '2014 2015 2016 ECM ECU';
  const r = await p.evaluate(async () => {
    settings.apiKey = 'x'; settings.interchangeMode = 'claude'; settings.interchangePrompt = 'Years {years} keywords {keywords}';
    setMode('partnumber');
    populateFields({ title: '2014-2016 Honda Accord Engine Control Module ECM OEM', yearStart: 2014, yearEnd: 2016, make: 'Honda', model: 'Accord', keywordYears: ['2014', '2015', '2016'], keywordTerms: ['ECM', 'ECU'] });
    await __wait(1500);
    const el = document.getElementById('your-price'); el.value = '89.00'; window._avgFilled = '89.00'; await __wait(450);
    const o = { box1: __words(document.querySelectorAll('.interchange-input')[0]), price: __words('your-price'), priceColour: getComputedStyle(el).color };
    el.value = '95.00'; el.dispatchEvent(new Event('input', { bubbles: true })); await __wait(450); o.priceTyped = __words('your-price');
    return o;
  });
  if (!/^2014:pick 2015:pick 2016:pick/.test(r.box1) || r.price !== '89.00:pick' || r.priceColour !== 'rgb(196, 181, 253)' || r.priceTyped !== '95.00:plain') throw new Error(JSON.stringify(r));
});
check('Regenerate keeps the title emoji; a colour of "extract from title" / N/A from the AI leaves the Color box empty (v585)', async p => {
  p.__ai = () => JSON.stringify({ title: '2014-2016 Honda Accord Engine Control Module ECM Plugs', yearStart: 2014, yearEnd: 2016, make: 'Honda', model: 'Accord', color: 'extract from title' });
  const r = await p.evaluate(async () => {
    settings.apiKey = 'x'; setMode('nopartnumber'); window._activeDescEmoji = '\u{1F527}';
    populateFields({ title: '2014-2016 Honda Accord Engine Control Module ECM OEM', color: 'N/A', yearStart: 2014, yearEnd: 2016, make: 'Honda', model: 'Accord' });
    const gen = { title: __g('listing-title'), color: __g('color') };
    __set('refinement-notes', 'plugs'); await regenListing(); await __wait(300);
    return { gen, regen: { title: __g('listing-title'), color: __g('color') } };
  });
  if (!r.gen.title.startsWith('\u{1F527} ') || r.gen.color !== '' || !r.regen.title.startsWith('\u{1F527} ') || !/Plugs/.test(r.regen.title) || r.regen.color !== '') throw new Error(JSON.stringify(r));
});
check('TRIAL in the SKU is white, next to a typed SKU too; Trial off relinks the linked price and it is lavender again (v586)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    __set('sku-bin', 'S9 B2'); const el = document.getElementById('your-price'); el.value = '89.00'; window._avgFilled = '89.00'; avgLinkRefresh(); await __wait(450);
    yoloToggle(); el.value = '45.00'; el.dispatchEvent(new Event('input', { bubbles: true })); await __wait(450);
    const sk = document.getElementById('sku-bin'); const span = sk._tokOv && Array.from(sk._tokOv.querySelectorAll('span')).find(x => x.textContent === 'TRIAL');
    const o = { sku: __words('sku-bin'), trialColour: span && getComputedStyle(span).color, s9: sk._tokOv && getComputedStyle(Array.from(sk._tokOv.querySelectorAll('span')).find(x => x.textContent === 'S9')).color, trialPrice: __words('your-price') };
    yoloToggle(); await __wait(450);
    o.back = { price: el.value, linked: window._avgFilled, L: getComputedStyle(document.getElementById('avg-link')).display, words: __words('your-price') };
    return o;
  });
  if (r.sku !== 'S9:plain B2:plain TRIAL:app' || r.trialColour !== 'rgb(232, 232, 232)' || r.trialPrice !== '45.00:plain') throw new Error(JSON.stringify(r));   // v587: a typed SKU is white too
  if (r.back.price !== '89.00' || r.back.linked !== '89.00' || r.back.L === 'none' || r.back.words !== '89.00:pick') throw new Error('after Trial: ' + JSON.stringify(r.back));
});
check('Placement on Vehicle: "extract from title" / N/A from the AI leaves it empty (v586)', async p => {
  p.__ai = () => JSON.stringify({ title: '2014-2016 Honda Accord Engine Control Module', make: 'Honda', model: 'Accord', location: 'extract from title' });
  const r = await p.evaluate(async () => {
    settings.apiKey = 'x'; setMode('nopartnumber');
    populateFields({ title: '2014-2016 Honda Accord Engine Control Module', make: 'Honda', model: 'Accord', location: 'extract from title' }); const gen = __g('location');
    __set('refinement-notes', 'oem'); await regenListing(); await __wait(200);
    populateFields({ title: '2014-2016 Honda Accord Mirror', location: 'Front Left' });
    return { gen, regen: __g('location'), real: __g('location') };
  });
  if (r.gen !== '' || r.real !== 'Front Left') throw new Error(JSON.stringify(r));
});
check('SKU box is white when typed; the part number choices the scan found are teal, one added by hand is not (v587)', async p => {
  const r = await p.evaluate(async () => {
    __set('sku-bin', 'S9 B2'); await __wait(450); const sku = getComputedStyle(document.getElementById('sku-bin')).color;
    const f = __files(1); uploadedFiles = f; __set('part-number', '84702-0R010'); updatePartNumber(); _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 0 }, f);
    setPNCandidates('84702-0R010', '87910-0R110'); __set('part-number', 'HAND1'); addPNExtra(); __set('part-number', '84702-0R010'); updatePartNumber(); renderPNCandidates();
    const btns = Array.from(document.querySelectorAll('#pn-cand-list button')).map(b => ({ t: b.textContent, bg: getComputedStyle(b).backgroundColor, c: getComputedStyle(b).color }));
    return { sku, btns };
  });
  const by = t => r.btns.find(b => b.t === t) || {};
  if (r.sku !== 'rgb(232, 232, 232)') throw new Error('SKU colour ' + r.sku);
  if (by('84702-0R010').bg !== 'rgb(20, 184, 166)' || by('87910-0R110').c !== 'rgb(20, 184, 166)' || by('HAND1').c === 'rgb(20, 184, 166)' || !by('HAND1').t) throw new Error(JSON.stringify(r.btns));
});
check('Part Number box by Price is white by default; the From listings number is lavender, From photo teal, differing letters marked (v588)', async p => {
  const r = await p.evaluate(async () => {
    setMode('partnumber'); __set('pn-display', '12345'); refreshPNVariants('12345'); await __wait(450);
    const plain = getComputedStyle(document.getElementById('pn-variants-display')).color;
    __set('part-number', '33920-66J11'); updatePartNumber(); _pnOfferListing('33920-66J10'); await __wait(100);
    const num = () => { const sp = document.querySelector('#pn-other span'); return sp ? { c: getComputedStyle(sp).color, marked: (sp.querySelector('b') || {}).textContent } : null; };
    const fromL = num(); pnUseOther(); await __wait(100); const fromP = num();
    return { plain, fromL, fromP, line: document.getElementById('pn-other').textContent };
  });
  if (r.plain !== 'rgb(232, 232, 232)' || !r.fromL || r.fromL.c !== 'rgb(196, 181, 253)' || r.fromL.marked !== '0' || !r.fromP || r.fromP.c !== 'rgb(20, 184, 166)') throw new Error(JSON.stringify(r));
});
check('Use button sits on the Part Number box with no gap, same height; hidden when there is nothing to swap (v588)', async p => {
  const r = await p.evaluate(async () => {
    setMode('partnumber'); __set('part-number', '33920-66J11'); updatePartNumber(); _pnOfferListing('33920-66J10'); await __wait(100);
    const pv = document.getElementById('pn-variants-display').getBoundingClientRect(), b = document.getElementById('pn-use-btn').getBoundingClientRect();
    const o = { gap: Math.round(b.left - pv.right), h: Math.round(b.height - pv.height), radius: getComputedStyle(document.getElementById('pn-variants-display')).borderTopRightRadius };
    _pnOfferListing('33920 66J11'); await __wait(100);
    o.hidden = getComputedStyle(document.getElementById('pn-use-btn')).display; o.radiusAfter = getComputedStyle(document.getElementById('pn-variants-display')).borderTopRightRadius;
    return o;
  });
  if (r.gap !== 0 || Math.abs(r.h) > 1 || r.radius !== '0px' || r.hidden !== 'none' || r.radiusAfter !== '4px') throw new Error(JSON.stringify(r));
});
check('Use button still says Use and swaps; the category More button is still the one the category code updates (v589)', async p => {
  const r = await p.evaluate(async () => {
    setMode('partnumber'); __set('part-number', '33920-66J11'); updatePartNumber(); _pnOfferListing('33920-66J10'); await __wait(100);
    window._lc = { categoryAll: [{ id: '33649', name: 'Mirrors', count: 3 }, { id: '33650', name: 'Glass', count: 1 }] };
    try { if (typeof renderCategoryVotes === 'function') renderCategoryVotes(); } catch (e) {}
    setCategoryField('33649', 'Mirrors'); await __wait(200);
    const use = document.getElementById('pn-use-btn'); const first = document.querySelector('.cat-chevron-btn');
    const o = { useText: use.textContent.trim(), firstChevronInCategory: !!(first && first.closest('.cat-search-wrap') && first.closest('.cat-search-wrap').querySelector('#ebay-category')) };
    use.click(); await __wait(100); o.afterUse = __g('pn-display');
    return o;
  });
  if (r.useText !== 'Use' || !r.firstChevronInCategory || r.afterUse !== '33920-66J10') throw new Error(JSON.stringify(r));
});
check('Linked price: changing it unlinks; going back to the same price links it again; not after a shipping change (v589)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    const el = document.getElementById('your-price'), L = () => getComputedStyle(document.getElementById('avg-link')).display !== 'none';
    const type = v => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
    el.value = '89.00'; window._avgFilled = '89.00'; window._avgLast = null; avgLinkRefresh(); await __wait(100);
    const o = { start: L() };
    type('95.00'); o.changed = L(); type('89.00'); o.back = L(); o.words = __words('your-price');
    adjustPrice(5); o.arrowUp = L(); adjustPrice(-5); o.arrowBack = L();
    type('95.00'); const sel = document.getElementById('shipping-policy-select');
    if (sel) { if (!sel.options.length) { sel.add(new Option('A', 'a')); sel.add(new Option('B', 'b')); } sel.selectedIndex = (sel.selectedIndex + 1) % sel.options.length || 0; if (sel.options.length < 2) sel.add(new Option('B2', 'b2')); sel.value = sel.options[sel.options.length - 1].value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
    type('89.00'); o.afterShip = L();
    return o;
  });
  if (!r.start || r.changed || !r.back || r.words !== '89.00:pick' || r.arrowUp || !r.arrowBack || r.afterShip) throw new Error(JSON.stringify(r));
});
check('Title Pool: button sits in the label row (title box keeps its full width); shows picked listings, your data and the exact AI text (v590)', async p => {
  p.__ai = () => JSON.stringify({ title: 'x' });
  const r = await p.evaluate(async () => {
    const t = document.getElementById('listing-title'), wrap = t.parentElement.getBoundingClientRect(), tb = t.getBoundingClientRect(), btn = document.getElementById('title-pool-btn').getBoundingClientRect();
    const o = { fullWidth: Math.round(wrap.width - tb.width), btnAbove: btn.bottom <= tb.top + 1 };
    openGenPool(); o.empty = document.getElementById('gp-body').textContent.includes('Nothing generated yet'); document.getElementById('gp-overlay').style.display = 'none';
    setMode('partnumber'); __set('part-number', '84702-0R010'); __set('sku-bin', 'S1 B1');
    window._lc = window._lc || {}; window._lc.source = 'pool';
    window._lc.dataPool = [{ title: 'Honda Accord Mirror Left OEM', price: '45', shipping: 0, categoryName: 'Mirrors', url: 'https://www.ebay.com/itm/111111111' }, { title: 'Accord Driver Mirror', price: '50', shipping: '9.5', url: 'https://www.ebay.com/itm/222222222' }];
    window._mpnOf = { '111111111': '76250-T2A-A01' }; window._fitRows = { '111111111': [{}, {}, {}] };
    await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify({ system: 'You write eBay titles', messages: [{ role: 'user', content: [{ type: 'text', text: 'LISTING TITLES: Honda Accord Mirror Left OEM | Accord Driver Mirror' }] }] }) });
    populateFields({ title: '2013-2015 Honda Accord Side Mirror Left OEM', make: 'Honda', model: 'Accord' });
    openGenPool(); const body = document.getElementById('gp-body');
    o.rows = body.querySelector('table').querySelectorAll('tbody tr').length; o.text = body.textContent; o.count = document.getElementById('gp-count').textContent;
    o.aiPre = (body.querySelector('pre') || {}).textContent || '';
    return o;
  });
  if (r.fullWidth !== 0 || !r.btnAbove || !r.empty) throw new Error('layout/empty: ' + JSON.stringify({ fullWidth: r.fullWidth, btnAbove: r.btnAbove, empty: r.empty }));
  if (r.rows !== 2 || !/Honda Accord Mirror Left OEM/.test(r.text) || !/76250-T2A-A01/.test(r.text) || !/3 vehicles/.test(r.text) || !/Free/.test(r.text) || !/\$9\.50/.test(r.text)) throw new Error('listings: ' + r.text.slice(0, 400));
  if (!/84702-0R010/.test(r.text) || !/S1 B1/.test(r.text) || !/Generate at/.test(r.count)) throw new Error('your data: ' + r.text.slice(0, 400));
  if (!/You write eBay titles/.test(r.aiPre) || !/LISTING TITLES: Honda Accord/.test(r.aiPre)) throw new Error('AI text: ' + r.aiPre);
});
check('Title Pool after Regenerate shows Regenerate, your notes and the Regenerate request; scan requests are never shown (v590)', async p => {
  p.__ai = e => /Only sort the photos/.test(e.text) ? '{}' : JSON.stringify({ title: '2013-2015 Honda Accord Side Mirror Set of 2 OEM', make: 'Honda', model: 'Accord' });
  const r = await p.evaluate(async () => {
    settings.apiKey = 'x'; setMode('partnumber'); window._lc = window._lc || {}; window._lc.dataPool = [{ title: 'A' }];
    populateFields({ title: '2013-2015 Honda Accord Side Mirror OEM', make: 'Honda', model: 'Accord' });
    __set('refinement-notes', 'set of 2'); await regenListing(); await __wait(200);
    document.getElementById('scan-btn').disabled = true;
    await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: 'SCAN PROMPT' }] }] }) });
    document.getElementById('scan-btn').disabled = false;
    openGenPool(); const body = document.getElementById('gp-body');
    return { count: document.getElementById('gp-count').textContent, text: body.textContent, pre: (body.querySelector('pre') || {}).textContent || '' };
  });
  if (!/Regenerate at/.test(r.count) || !/set of 2/.test(r.text) || /SCAN PROMPT/.test(r.pre) || !r.pre) throw new Error(JSON.stringify({ count: r.count, pre: r.pre.slice(0, 200) }));
});
// fake eBay item lookups for the Specifics toggle
async function fakeFitment(p) {
  p.__fitCalls = 0;
  await p.route('**/api/fitment/check', async route => {
    p.__fitCalls++; const ids = JSON.parse(route.request().postData() || '{}').ids || [];
    const fit = {}, mpn = {}, specs = {};
    ids.forEach(id => { fit[id] = [{ Year: '2014', Make: 'Honda', Model: 'Accord' }]; mpn[id] = '76250-T2A-A01'; specs[id] = { Brand: 'Honda', 'Placement on Vehicle': id === '111111111' ? 'Left, Front' : 'Left', Color: 'Black' }; });
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ fit, mpn, specs }) });
  });
}
const GEN = async (p, on) => p.evaluate(async on => {
  settings.apiKey = 'x'; settings.useItemSpecifics = on; updateUseSpecsUI(); setMode('partnumber'); __set('part-number', '76250-T2A-A01'); updatePartNumber();
  window._specsOf = {}; window._fitRows = {};
  window._lc = window._lc || {};
  window._lc.dataPool = [{ title: '2013-2017 Honda Accord Left Mirror OEM', url: 'https://www.ebay.com/itm/111111111', price: '60' }, { title: 'Accord Driver Side Mirror', url: 'https://www.ebay.com/itm/222222222', price: '55' }];
  window._aiReqLog = [];
  await searchEbay(false, { overrideTitles: window._lc.dataPool.map(i => i.title) });
  await __wait(300);
  const gen = (window._aiReqLog || []).filter(e => !e.scan && e.use !== 'simple' && /ACTUAL eBay listing titles/.test(e.text)).pop();
  openGenPool(); const body = document.getElementById('gp-body');
  return { text: gen ? gen.text : '', title: __g('listing-title'), count: document.getElementById('gp-count').textContent, pool: body.textContent,
    toggle: getComputedStyle(document.getElementById('specs-toggle')).backgroundColor };
}, on);
check('Scan header: Auto and Specifics toggles, Identify Part and Scan all fit inside the box (v591)', async p => {
  const r = await p.evaluate(() => { const h = document.getElementById('scan-btn').closest('.card-header').getBoundingClientRect();
    return ['autoscan-toggle', 'specs-toggle', 'identify-part-btn', 'scan-btn'].map(id => { const b = document.getElementById(id).getBoundingClientRect(); return id + ':' + (b.left >= h.left - 1 && b.right <= h.right + 1 ? 'in' : 'OUT'); }); });
  if (r.some(x => /OUT/.test(x))) throw new Error(r.join(' '));
});
check('Specifics toggle OFF: Generate sends titles only and makes no item lookups (v591)', async p => {
  await fakeFitment(p);
  p.__ai = e => /ACTUAL eBay listing titles/.test(e.text) ? JSON.stringify({ title: '2013-2017 Honda Accord Left Side Mirror OEM', make: 'Honda', model: 'Accord', yearStart: 2013, yearEnd: 2017 }) : '';
  const r = await GEN(p, false);
  if (!r.text || /Item specifics/.test(r.text) || p.__fitCalls !== 0 || !/Accord Left Side Mirror/.test(r.title) || !/titles only/.test(r.count)) throw new Error(JSON.stringify({ calls: p.__fitCalls, count: r.count, title: r.title, text: r.text.slice(0, 300) }));
});
check('Specifics toggle ON: Generate adds each listing\'s item specifics under its title; the Pool shows them (v591, server v536)', async p => {
  await fakeFitment(p);
  p.__ai = e => /ACTUAL eBay listing titles/.test(e.text) ? JSON.stringify({ title: '2013-2017 Honda Accord Left Side Mirror OEM', make: 'Honda', model: 'Accord', yearStart: 2013, yearEnd: 2017 }) : '';
  const r = await GEN(p, true);
  if (!/1\. "2013-2017 Honda Accord Left Mirror OEM"\n\s+Item specifics: Brand: Honda; Placement on Vehicle: Left, Front; Color: Black/.test(r.text)) throw new Error('AI text: ' + r.text.slice(0, 500));
  if (!/2\. "Accord Driver Side Mirror"\n\s+Item specifics: .*Placement on Vehicle: Left;/.test(r.text) || !/where they disagree, go with what most listings say/.test(r.text)) throw new Error('AI text 2: ' + r.text.slice(0, 600));
  if (p.__fitCalls < 1 || !/titles \+ item specifics/.test(r.count) || !/Placement on Vehicle:\s*Left, Front/.test(r.pool) || !/Accord Left Side Mirror/.test(r.title) || r.toggle === 'rgba(0, 0, 0, 0)') throw new Error(JSON.stringify({ calls: p.__fitCalls, count: r.count, title: r.title }));
});
check('Trial: a scanned SKU stays teal and TRIAL is white (v586); switching Trial off keeps it teal (v583, v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    const f = __files(1); uploadedFiles = f; __set('sku-bin', 'S123 B7'); _scanRemember({ sku: 'S123', bin: 'B7', skuPhoto: 0, binPhoto: 0 }, f);
    __set('your-price', '50'); yoloToggle(); await __wait(450); const on = __words('sku-bin');
    yoloToggle(); await __wait(450); return { on, off: __words('sku-bin'), offTeal: __teal('sku-bin') };
  });
  if (r.on !== 'S123:scan B7:scan TRIAL:app' || r.off !== 'S123:scan B7:scan' || !r.offTeal) throw new Error(JSON.stringify(r));
});
check('Your own listings stay plain: List Another and a saved pigtail; Use and category Pick are lavender (v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    const lav = id => document.getElementById(id).classList.contains('pick-filled');
    applyOtherSide({ title: 'Toyota RAV4 Black Mirror Left', price: '99', shippingPolicyId: '' }, false); await __wait(600);
    const o = { other: __words('listing-title') };
    window._cp = { sel: new Set([0, 1]), items: [{ categoryId: '33649', categoryName: 'Mirrors' }, { categoryId: '33649', categoryName: 'Mirrors' }] };
    try { catPickUse(); } catch (e) { o.cpErr = e.message; } await __wait(450); o.cat = __words('ebay-category');
    setMode('partnumber'); __set('part-number', '33920-66J11'); updatePartNumber(); _pnOfferListing('33920-66J10'); pnUseOther(); await __wait(450);
    o.use = lav('pn-variants-display'); pnUseOther(); await __wait(450); o.useBack = lav('pn-variants-display');
    __set('listing-title', '2013-2015 Honda Accord Engine Wire Harness OEM'); __set('year-range', '2013-2015'); __set('make', 'Honda'); __set('model', 'Accord'); __set('part-type', 'Wire Harness');
    __set('pn-display', '32110-5A2-A01'); savePigtailHistory('123456789012'); resetForm(''); await __wait(300);
    applyPigtail(0); await __wait(700);
    o.pig = { type: __g('part-type'), title: __words('listing-title'), pd: __g('pn-display'), pvLav: lav('pn-variants-display'), pvTeal: document.getElementById('pn-variants-display').classList.contains('scan-filled') };
    return o;
  });
  if (/:pick|:scan/.test(r.other)) throw new Error('List Another: ' + r.other);
  if (r.cat && !/33649:pick/.test(r.cat)) throw new Error('category: ' + r.cat);
  if (!r.use || r.useBack) throw new Error('Use: ' + JSON.stringify(r));
  if (r.pig.type !== 'Wire Harness' || /:pick|:scan/.test(r.pig.title) || !/^Plugs:plain/.test(r.pig.title) || r.pig.pd !== '32110-5A2-A01' || r.pig.pvLav || r.pig.pvTeal) throw new Error('pigtail: ' + JSON.stringify(r.pig));
});
check('List Pigtail from the form you just made: carried words keep their colour, pigtail words are plain, a scanned number stays teal (v584)', async p => {
  await p.evaluate(WORDS);
  const r = await p.evaluate(async () => {
    setMode('partnumber'); const f = __files(1); uploadedFiles = f; __set('part-number', '84702-0R010'); updatePartNumber(); _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 0 }, f);
    populateFields({ title: '2013-2015 Honda Accord Engine Wire Harness OEM', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }); await __wait(400);
    __set('part-type', 'Wire Harness');
    applyPigtail(null); await __wait(800);
    return { title: __words('listing-title'), box1: __words(document.querySelectorAll('.interchange-input')[0]), make: __words('make'), type: __g('part-type'),
      pvTeal: document.getElementById('pn-variants-display').classList.contains('scan-filled') };
  });
  if (!/^Plugs:plain for:plain 2013:pick 2015:pick Honda:pick Accord:pick/.test(r.title) || !/Honda:pick Accord:pick/.test(r.title) || r.make !== 'Honda:pick' || r.type !== 'Wire Harness' || !r.pvTeal) throw new Error(JSON.stringify(r));
});
check('Typing in a coloured box works normally (value, cursor, selection untouched by the colour layer) (v584)', async p => {
  await p.evaluate(() => { setMode('partnumber'); populateFields({ title: '2013-2015 Honda Accord Side View Mirror OEM', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }); });
  await p.waitForTimeout(400);
  await p.evaluate(() => { const a = document.getElementById('auth-overlay'); if (a) a.classList.add('hidden'); });   // the sign-in screen covers the page in the test browser
  await p.click('#listing-title'); await p.keyboard.press('End'); await p.keyboard.type(' Set of 2'); await p.keyboard.press('Home'); await p.keyboard.type('X ');
  await p.waitForTimeout(450);
  const r = await p.evaluate(() => { const t = document.getElementById('listing-title'); return { v: t.value, active: document.activeElement === t, caret: t.selectionStart, ov: t._tokOv && t._tokOv.textContent }; });
  if (r.v !== 'X 2013-2015 Honda Accord Side View Mirror OEM Set of 2' || !r.active || r.caret !== 2 || r.ov !== r.v) throw new Error(JSON.stringify(r));
});

// ---------- scan memory ----------
check('Removing one photo clears only what came from it; typed values stay; Remove all clears the rest', async p => {
  const r = await p.evaluate(async () => {
    const f = __files(3); uploadedFiles = f.slice();
    __set('part-number', '84702-0R010'); __set('sku-bin', 'S123 B7'); __set('sku-field', 'S123'); __set('bin-field', 'B7'); __set('np-vehicle', '2019 Toyota RAV4'); __set('pkg-length', '20'); __set('pkg-weight', '5');
    _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 1, sku: 'S123', skuPhoto: 2, bin: 'B7', binPhoto: 2, year: '2019', make: 'Toyota', model: 'RAV4', vehiclePhoto: 2, pkgLength: 20, pkgWeight: 5 }, f);
    __set('np-vehicle', '2018 Toyota RAV4');   // typed over by hand
    removePhoto(2);
    const a = { sku: __g('sku-bin'), veh: __g('np-vehicle'), pn: __g('part-number'), len: __g('pkg-length') };
    trashAllPhotos();
    a.pnAfter = __g('part-number'); a.lenAfter = __g('pkg-length'); a.vehAfter = __g('np-vehicle');
    return a;
  });
  if (r.sku !== '' || r.veh !== '2018 Toyota RAV4' || r.pn !== '84702-0R010' || r.len !== '20') throw new Error('after removing photo 3: ' + JSON.stringify(r));
  if (r.pnAfter !== '' || r.lenAfter !== '' || r.vehAfter !== '2018 Toyota RAV4') throw new Error('after Remove all: ' + JSON.stringify(r));
});
check('Removing the first photo clears box size and weight', async p => {
  const r = await p.evaluate(() => {
    const f = __files(2); uploadedFiles = f.slice(); __set('pkg-length', '20'); __set('pkg-weight', '5');
    _scanRemember({ pkgLength: 20, pkgWeight: 5 }, f); removePhoto(0); return [__g('pkg-length'), __g('pkg-weight')];
  });
  if (r.join('') !== '') throw new Error(JSON.stringify(r));
});

// ---------- List Another ----------
check('List Another (Duplicate) keeps the scanned values and the photos (v570)', async p => {
  const r = await p.evaluate(async () => {
    const f = __files(3); uploadedFiles = f.slice();
    __set('part-number', '84702-0R010'); __set('sku-bin', 'S123 B7'); __set('np-vehicle', '2019 Toyota RAV4'); __set('pkg-length', '20');
    _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 1, sku: 'S123', skuPhoto: 2, bin: 'B7', binPhoto: 2, year: '2019', make: 'Toyota', model: 'RAV4', vehiclePhoto: 2, pkgLength: 20 }, f);
    applyOtherSide({ title: 'Toyota RAV4 Black Mirror Left', price: '99', shippingPolicyId: '' }, false);
    await __wait(600);
    return { title: __g('listing-title'), pn: __g('part-number'), sku: __g('sku-bin'), veh: __g('np-vehicle'), len: __g('pkg-length'), photos: uploadedFiles.length, teal: __teal('part-number') };
  });
  if (r.pn !== '84702-0R010' || r.sku !== 'S123 B7' || r.veh !== '2019 Toyota RAV4' || r.len !== '20' || r.photos !== 3 || !r.teal || !/RAV4/.test(r.title)) throw new Error(JSON.stringify(r));
});

// ---------- teal ----------
check('Scanned boxes are teal; typing over one takes the teal off (v570)', async p => {
  const r = await p.evaluate(async () => {
    const f = __files(1); uploadedFiles = f; __set('sku-bin', 'S1 B1'); _scanRemember({ sku: 'S1', bin: 'B1', skuPhoto: 0, binPhoto: 0 }, f); await __wait(500);
    const before = __teal('sku-bin'); const el = document.getElementById('sku-bin'); el.value = 'S9'; el.dispatchEvent(new Event('input', { bubbles: true }));
    return [before, __teal('sku-bin')];
  });
  if (!r[0] || r[1]) throw new Error(JSON.stringify(r));
});
check('Part Number box by Price is teal for a scanned number; Use swap takes it off (v571)', async p => {
  const r = await p.evaluate(async () => {
    const f = __files(1); uploadedFiles = f; __set('part-number', '84702-0R010'); updatePartNumber(); _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 0 }, f); await __wait(500);
    const pv = document.getElementById('pn-variants-display'), a = pv.classList.contains('scan-filled');
    __set('pn-display', '99999'); await __wait(500); return [a, pv.classList.contains('scan-filled')];
  });
  if (!r[0] || r[1]) throw new Error(JSON.stringify(r));
});
check('Switching to a second scanned part number stays teal; one added by hand is not (v576)', async p => {
  const r = await p.evaluate(async () => {
    const f = __files(1); uploadedFiles = f; __set('part-number', '84702-0R010'); updatePartNumber(); _scanRemember({ partNumber: '84702-0R010', partNumberPhotoIndex: 0 }, f);
    setPNCandidates('84702-0R010', '87910-0R110'); pickPNCandidate(1); await __wait(500); const a = __teal('part-number');
    __set('part-number', 'HAND1'); addPNExtra(); __set('part-number', '87910-0R110'); updatePartNumber(); pickPNCandidate(2); await __wait(500);
    const b = __teal('part-number'); pickPNCandidate(1); trashAllPhotos(); return [a, b, __g('part-number')];
  });
  if (!r[0] || r[1] || r[2] !== '') throw new Error(JSON.stringify(r));
});

// ---------- Pick search ----------
check('No Part Number: first Pick searches with colour and side; No Filters drops them; View Sold drops colour (v572)', async p => {
  const r = await p.evaluate(async () => {
    settings.ebayAuthMode = 'app'; __ai(() => ({ items: [], total: 0 }));
    setMode('nopartnumber'); __set('np-vehicle', '2015 Honda Accord'); parseVehicleInput(); __set('np-desc', 'Black Side View Mirror');
    document.querySelector('input[name="nploc"][value="Driver"]').checked = true; updateNoPartSearch();
    openSellSimilarFromNP(); await __wait(600);
    return { first: __g('ss-refine-query'), noFilters: _ssNoFilterQuery(), sold: _getEbayQuery() };
  });
  if (!/black/i.test(r.first) || !/driver/i.test(r.first)) throw new Error('first Pick: ' + r.first);
  if (/black|driver/i.test(r.noFilters)) throw new Error('No Filters: ' + r.noFilters);
  if (/black/i.test(r.sold)) throw new Error('View Sold: ' + r.sold);
});

// ---------- colour ----------
check('Picked colour wins after Generate (title + Color box) (v573)', async p => {
  const r = await p.evaluate(() => {
    setMode('nopartnumber'); __set('np-desc', 'Side View Mirror'); selectColor('Black');
    populateFields({ title: 'Honda Accord Gray Side View Mirror Driver OEM', color: 'Gray', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' });
    return [__g('listing-title'), __g('color')];
  });
  if (!/Black/.test(r[0]) || /Gray/.test(r[0]) || r[1] !== 'Black') throw new Error(JSON.stringify(r));
});
check('Missing colour goes in the title before OEM; filler dropped to fit 80; else box 3 (v574)', async p => {
  const r = await p.evaluate(async () => {
    settings.apiKey = 'x'; __ai(b => b.includes('BOX 3') ? 'Door Mirror' : b.includes('BOX 2') ? 'Genuine Authentic' : '2013 2014 2015');
    setMode('nopartnumber'); __set('np-desc', 'Side View Mirror'); selectColor('Black');
    populateFields({ title: 'Honda Accord Side View Mirror Driver Power Heated OEM', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }); await __wait(400);
    const a = __g('listing-title');
    document.getElementById('listing-title').value = '2013-2015 Honda Accord Sedan Side View Mirror Driver Power Heated Signal OEM'; _npColorInTitle('Black');
    const b = __g('listing-title');
    populateFields({ title: 'Honda Accord Sedan Coupe Side View Mirror Driver Power Heated Turn Signal Puddle', yearStart: 2013, yearEnd: 2015, make: 'Honda', model: 'Accord' }); await __wait(1200);
    return { a, b, c: __g('listing-title'), box3: document.querySelectorAll('.interchange-input')[2].value };
  });
  if (!/Black OEM$/.test(r.a)) throw new Error('short title: ' + r.a);
  if (!/Black/.test(r.b) || /OEM/.test(r.b) || r.b.length > 80) throw new Error('OEM drop: ' + r.b);
  if (r.c.length > 80 || /Black/.test(r.c) || !/^Black\b/.test(r.box3)) throw new Error('box 3: ' + JSON.stringify(r));
});
check('N/A leaves the AI colour; Has Part Number mode leaves the AI colour', async p => {
  const r = await p.evaluate(() => {
    setMode('nopartnumber'); __set('np-desc', 'Side View Mirror'); selectColor('N/A'); populateFields({ title: 'Honda Accord Gray Mirror', color: 'Gray' });
    const a = __g('color'); setMode('partnumber'); populateFields({ title: 'Honda Accord Gray Mirror', color: 'Gray' }); return [a, __g('color')];
  });
  if (r[0] !== 'Gray' || r[1] !== 'Gray') throw new Error(JSON.stringify(r));
});
check('Right colour picker updates the listing and the left picker, in both modes (v575)', async p => {
  const r = await p.evaluate(() => {
    setMode('partnumber'); __set('listing-title', '13-15 Honda Accord Gray Side Mirror OEM'); __rightPick('Black');
    const a = { title: __g('listing-title'), color: __g('color') }; setMode('nopartnumber'); a.left = __leftActive();
    __rightPick('Red'); a.title2 = __g('listing-title'); a.left2 = __leftActive(); a.desc = __g('np-desc'); return a;
  });
  if (!/Black/.test(r.title) || r.color !== 'Black' || r.left !== 'Black' || !/Red/.test(r.title2) || r.left2 !== 'Red' || !/Red/.test(r.desc)) throw new Error(JSON.stringify(r));
});

// ---------- interchange ----------
check('Box 3: BSM removed unless blind spot is mentioned; OEM always in box 2 or 3 (v574)', async p => {
  const r = await p.evaluate(async () => {
    settings.apiKey = 'x'; __ai(b => b.includes('BOX 3') ? 'Door Mirror BSM Blind Spot Monitor Power Mirror' : 'Genuine Authentic');
    setMode('partnumber'); const i = () => Array.from(document.querySelectorAll('.interchange-input')).map(x => x.value);
    __set('listing-title', '2013-2015 Honda Accord Side View Mirror Driver'); await fillExtraInterchange({ keywords: 'mirror', make: 'Honda', model: 'Accord', loc: 'Driver' }); const a = i();
    __set('listing-title', '2013-2015 Honda Accord Side View Mirror Blind Spot'); await fillExtraInterchange({ keywords: 'mirror', make: 'Honda', model: 'Accord', loc: 'Driver' }); return [a, i()];
  });
  if (/bsm|blind/i.test(r[0][2])) throw new Error('BSM kept: ' + r[0][2]);
  if (!/bsm/i.test(r[1][2])) throw new Error('BSM wrongly removed: ' + r[1][2]);
  if (!/\bOEM\b/.test(r[0][1] + ' ' + r[0][2])) throw new Error('no OEM: ' + JSON.stringify(r[0]));
});
check('Old saved box 3 prompt (with the BSM example) is replaced by the new one (v574)', async p => {
  const ok = await p.evaluate(() => { settings.interchangePrompt3 = 'x Industry abbreviations buyers use are fine (BSM, BSW) x'; return ichPrompt(3) === DEFAULT_INTERCHANGE_PROMPT_3; });
  if (!ok) throw new Error('old prompt still used');
});

// ---------- listing part number ----------
check('Listing part number: majority wins, dashes/spaces ignored, repeated number collapses, differing letter marked (v565-567)', async p => {
  const r = await p.evaluate(() => {
    window._mpnOf = { '111111111': '33920-66J11', '222222222': '33920 66J11 3392066J11 33920-66J11', '333333333': '99999-00000' };
    const items = ['111111111', '222222222', '333333333'].map(id => ({ url: 'https://www.ebay.com/itm/' + id }));
    return { best: _pnFromListings(items), same: _pnSame('33920-66J11', '3392066J11'), diff: _pnDiffHtml('33920-66J11', '3392O66J11') };
  });
  if (r.best.replace(/\s/g, '') !== '3392066J11') throw new Error('majority: ' + r.best);
  if (!r.same) throw new Error('dashes not ignored');
  if (!/<b[^>]*>0<\/b>/.test(r.diff)) throw new Error('diff not marked: ' + r.diff);
});

// ---------- fitment ----------
check('Fitment: only vehicles at least 2 listings agree on; needs 2 listings with fitment', async p => {
  const r = await p.evaluate(() => {
    const v = (y, mo) => ({ Year: y, Make: 'Honda', Model: mo });
    window._fitRows = { '111111111': [v(2013, 'Accord'), v(2014, 'Accord')], '222222222': [v(2013, 'Accord'), v(2015, 'Accord')], '333333333': [] };
    const it = id => ({ url: 'https://www.ebay.com/itm/' + id });
    return { two: _fitAgree([it('111111111'), it('222222222'), it('333333333')]).rows.map(x => x.Year), one: _fitAgree([it('111111111')]).rows.length };
  });
  if (r.two.join() !== '2013' || r.one !== 0) throw new Error(JSON.stringify(r));
});

// ---------- title ----------
check('Generated title never goes over 80 characters', async p => {
  const n = await p.evaluate(() => { setMode('partnumber'); populateFields({ title: 'Honda Accord '.repeat(10) + 'Mirror', yearStart: 2013, yearEnd: 2015 }); return __g('listing-title').length; });
  if (n > 80) throw new Error(n + ' characters');
});

// ---------- run ----------
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r)); base = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  let pass = 0, fail = 0;
  for (const c of checks) {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errs = []; page.on('pageerror', e => errs.push(e.message));
    await page.route(u => !u.href.startsWith(base), r => r.abort());   // nothing leaves the test browser
    await page.route(u => u.href.startsWith(base + '/api/') && !u.href.includes('/api/ai/messages'), r => r.abort());
    await fakeAI(page);
    try {
      await page.goto(base + '/'); await page.waitForTimeout(1200); await page.evaluate(HELPERS);
      await c.fn(page, errs);
      if (errs.length && c.name !== 'Page loads with no errors') throw new Error('page error: ' + errs.join(' | '));
      console.log('PASS  ' + c.name); pass++;
    } catch (e) { console.log('FAIL  ' + c.name + '\n        ' + String(e.message).split('\n')[0].slice(0, 300)); fail++; }
    await page.close();
  }
  await browser.close(); server.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
