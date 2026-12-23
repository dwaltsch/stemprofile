/**
 * Robustness Test Suite
 *
 * Hostile and broken inputs (crafted share links, malformed route files,
 * corrupted storage) must load safely or fail with a clear error: no crash,
 * no NaN in rendered output, and bounded work.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import './helpers/dom-shim.js';
import { createStore } from '../js/store.js';
import { renderFuelingSVG } from '../js/fueling-renderer.js';
import { renderClimbDetailStackSVG, getEligibleDetailClimbs } from '../js/renderer/climb-detail.js';
import { parseRouteFile } from '../js/parser.js';
import { normalizeCoordinates } from '../js/units.js';
import { MAX_DETAIL_CLIMBS, MAX_ROUTE_KM, MAX_TRACK_POINTS, MAX_IMPORTED_WAYPOINTS, MAX_TITLE_CHARS, MAX_LABEL_CHARS, MAX_FILE_BYTES } from '../js/limits.js';
import { handleRouteFile } from '../js/ui/dropzone.js';
import { installStubDocument } from './helpers/stub-document.js';
import { savePlan, loadPlan, PLAN_INDEX_KEY, MAX_SAVED_PLANS } from '../js/plan-storage.js';
import { renderProfileSVG } from '../js/renderer.js';
import { generatePrintSheetMarkup, MAX_PRINT_CELLS } from '../js/export.js';
import { buildSpatialBlocks, MAX_SPATIAL_BLOCKS, dropPositionSpikes } from '../js/signal.js';
import {
  clampSettings,
  SETTING_LIMITS,
  compressPayload,
  deserializeHashToState,
  decompressPayload,
  sanitizePayload,
  MAX_LINK_CHARS,
  MAX_DECOMPRESSED_BYTES,
  MAX_SHARED_POINTS,
  MAX_SHARED_WAYPOINTS,
  serializeStateToHash,
  serializeBinaryState,
  deserializeBinaryState
} from '../js/share.js';

/**
 * A decoded share payload as an attacker could shape it. store.loadPayload is the
 * trust boundary for every link format, so hostile payloads are fed to it directly.
 */
function rawPayload({ t, coords, s, w }) {
  return { title: t, coords, settings: s, waypoints: w };
}

/** Builds a real share link for a loaded store state. */
async function linkFor(state) {
  return serializeStateToHash(state);
}

const routeCoords = Array.from({ length: 2000 }, (_, i) => [45 + i * 0.001, 6, 500 + 300 * Math.sin(i / 100)]);

describe('Robustness: Setting Limits', () => {
  it('clamps numeric settings to the UI ranges', () => {
    const out = clampSettings({ widthMm: 1e6, heightMm: -5, radiusMm: 99, smoothingWindow: 1e5, printCopies: 20000, blockSizeM: 1 });
    assert.equal(out.widthMm, SETTING_LIMITS.widthMm[1]);
    assert.equal(out.heightMm, SETTING_LIMITS.heightMm[0]);
    assert.equal(out.radiusMm, SETTING_LIMITS.radiusMm[1]);
    assert.equal(out.smoothingWindow, SETTING_LIMITS.smoothingWindow[1]);
    assert.equal(out.printCopies, SETTING_LIMITS.printCopies[1]);
    assert.equal(out.blockSizeM, SETTING_LIMITS.blockSizeM[0]);
  });

  it('keeps continuous mode, parses numeric strings, drops non-finite values', () => {
    const out = clampSettings({ blockSizeM: 0, widthMm: '120', heightMm: NaN, theme: 'dark' });
    assert.equal(out.blockSizeM, 0);
    assert.equal(out.widthMm, 120);
    assert.equal('heightMm' in out, false);
    assert.equal(out.theme, 'dark');
  });

  it('clamps values typed into the UI via store.updateSettings', () => {
    const store = createStore();
    store.updateSettings({ printCopies: 1e6, widthMm: 5 });
    assert.equal(store.getState().settings.printCopies, 16);
    assert.equal(store.getState().settings.widthMm, 20);
  });

  for (const [name, s] of [
    ['printCopies: 20000', { printCopies: 20000 }],
    ['blockSizeM: 1', { blockSizeM: 1 }],
    ['widthMm: 100000', { widthMm: 100000 }],
    ['smoothingWindow: 100000', { smoothingWindow: 100000 }]
  ]) {
    it(`a shared payload with ${name} loads and renders a bounded sticker and sheet`, () => {
      const store = createStore();
      assert.equal(store.loadPayload(rawPayload({ t: 'x', coords: routeCoords, s })), true);
      const state = store.getState();
      const svg = renderProfileSVG(state);
      const sheet = generatePrintSheetMarkup(state);
      assert.ok(state.blocks.length <= MAX_SPATIAL_BLOCKS);
      assert.ok(svg.length < 2e6, `profile SVG ${svg.length} chars`);
      assert.ok(sheet.count <= 16);
      assert.ok(!/NaN/.test(svg));
    });
  }
});

describe('Robustness: Render Hard Caps', () => {
  it('never builds more than MAX_SPATIAL_BLOCKS columns', () => {
    const points = Array.from({ length: 1000 }, (_, i) => ({ dist: i * 200, smoothEle: 100 + i }));
    const blocks = buildSpatialBlocks(points, 199800, 1);
    assert.ok(blocks.length <= MAX_SPATIAL_BLOCKS);
    assert.ok(Math.abs(blocks[blocks.length - 1].endDist - 199800) < 1e-6, 'blocks still cover the route');
  });

  it('never builds more than MAX_PRINT_CELLS print cells', () => {
    const store = createStore();
    store.setTrack({ title: 'x', coords: routeCoords });
    assert.equal(generatePrintSheetMarkup(store.getState(), { copies: 100000 }).count, MAX_PRINT_CELLS);
  });
});

describe('Robustness: Share Link Size Limits', () => {
  it('rejects a compression bomb without inflating it fully', async () => {
    const bomb = await compressPayload(new Uint8Array(200 * 1024 * 1024));
    // Count inflated bytes actually produced by wrapping DecompressionStream
    const Original = globalThis.DecompressionStream;
    let inflated = 0;
    globalThis.DecompressionStream = class {
      constructor(format) {
        const inner = new Original(format);
        this.writable = inner.writable;
        this.readable = inner.readable.pipeThrough(new TransformStream({
          transform(chunk, ctrl) { inflated += chunk.length; ctrl.enqueue(chunk); }
        }));
      }
    };
    try {
      assert.equal(await decompressPayload(bomb), null);
    } finally {
      globalThis.DecompressionStream = Original;
    }
    assert.ok(inflated < MAX_DECOMPRESSED_BYTES + 1024 * 1024, `inflated ${inflated} bytes before stopping`);
  });

  it('rejects links longer than MAX_LINK_CHARS', async () => {
    assert.equal(await decompressPayload('A'.repeat(MAX_LINK_CHARS + 1)), null);
  });

  it('still decodes normal share links', async () => {
    const source = createStore();
    source.setTrack({ title: 'ok', coords: routeCoords });
    const payload = await deserializeHashToState(await linkFor(source.getState()));
    assert.equal(payload.title, 'ok');
    assert.equal(createStore().loadPayload(payload), true);
  });

  it('a crafted share link with blockSizeM: 1 still renders bounded', async () => {
    const source = createStore();
    source.setTrack({ title: 'x', coords: routeCoords });
    const hostile = { ...source.getState(), settings: { ...source.getState().settings, blockSizeM: 1 } };
    const store = createStore();
    assert.equal(store.loadPayload(await deserializeHashToState(await linkFor(hostile))), true);
    assert.ok(store.getState().blocks.length <= MAX_SPATIAL_BLOCKS);
  });

  it('rejects old JSON-format links (only the current binary format is accepted)', async () => {
    const json = new TextEncoder().encode(JSON.stringify({ t: 'x', coords: routeCoords }));
    assert.equal(await deserializeHashToState('#stage=' + await compressPayload(json)), null);
  });

  it('thins oversized coordinate lists evenly and caps waypoints', () => {
    const coords = Array.from({ length: 500000 }, (_, i) => [45 + i * 1e-5, 6, 500]);
    const waypoints = Array.from({ length: 5000 }, (_, i) => ({ distM: i, type: 'feed' }));
    const out = sanitizePayload({ coords, waypoints });
    assert.equal(out.coords.length, MAX_SHARED_POINTS);
    assert.deepEqual(out.coords[0], coords[0]);
    assert.deepEqual(out.coords[out.coords.length - 1], coords[coords.length - 1]);
    assert.equal(out.waypoints.length, MAX_SHARED_WAYPOINTS);
  });
});

/** Loads coords into a fresh store and renders every sticker kind. */
function loadAndRenderAll(coords) {
  const store = createStore();
  store.setTrack({ title: 't', coords });
  const s = store.getState();
  const out = renderProfileSVG(s) + renderFuelingSVG(s) + renderClimbDetailStackSVG(s).svg;
  return { state: s, out };
}

const straight = (n, ele) => Array.from({ length: n }, (_, i) => ({ lat: 45 + i * 0.001, lon: 6, ele: ele(i) }));

describe('Robustness: Invalid Coordinates', () => {
  it('rejects a route whose points are all identical', () => {
    assert.throws(() => loadAndRenderAll(Array.from({ length: 50 }, () => ({ lat: 45, lon: 6, ele: 500 }))), /distinct/);
  });

  it('fills NaN, Infinity and text elevations instead of leaking NaN', () => {
    const { out, state } = loadAndRenderAll(straight(100, i => (i % 3 ? NaN : (i % 2 ? Infinity : 500))));
    assert.ok(!/NaN|Infinity/.test(out));
    assert.ok(state.points.every(p => Number.isFinite(p.smoothEle)));
    const strings = loadAndRenderAll(straight(100, () => 'abc'));
    assert.ok(!/NaN/.test(strings.out));
  });

  it('fills physically impossible elevations from neighbours', () => {
    const coords = normalizeCoordinates([[45, 6, 1e7], [45.001, 6, 400], [45.002, 6, -1e9], [45.003, 6, 420]]);
    assert.deepEqual(coords.map(c => c.ele), [400, 400, 400, 420]);
  });

  it('skips null entries instead of placing them at 0,0', () => {
    const coords = normalizeCoordinates([null, { lat: 45, lon: 6, ele: 1 }, undefined, 'x', [45.01, 6, 2]]);
    assert.equal(coords.length, 2);
    const { state } = loadAndRenderAll([null, { lat: 45, lon: 6, ele: 1 }, undefined, { lat: 45.01, lon: 6, ele: 2 }, { lat: 45.02, lon: 6, ele: 3 }]);
    assert.ok(state.stats.totalDist < 5000, `distance ${state.stats.totalDist}`);
  });

  it('drops out-of-range latitude / longitude', () => {
    assert.equal(normalizeCoordinates([[500, 6, 1], [45, 900, 1], [45, 6, 1], [-91, 0, 1]]).length, 1);
    assert.throws(() => loadAndRenderAll(Array.from({ length: 100 }, (_, i) => ({ lat: 500 + i, lon: 900, ele: 500 }))));
  });

  it('GPX: <ele>1e400</ele> does not produce Infinity', () => {
    const gpx = '<?xml version="1.0"?><gpx><trk><trkseg>' +
      '<trkpt lat="45" lon="6"><ele>100</ele></trkpt><trkpt lat="45.01" lon="6"><ele>1e400</ele></trkpt>' +
      '<trkpt lat="45.02" lon="6"><ele>120</ele></trkpt></trkseg></trk></gpx>';
    const { coords } = parseRouteFile(gpx, 'a.gpx');
    const { out } = loadAndRenderAll(coords);
    assert.ok(!/NaN|Infinity/.test(out));
  });

  it('payloads with garbage coordinates are rejected or cleaned', () => {
    const store = createStore();
    assert.equal(store.loadPayload(rawPayload({ t: 'x', coords: ['a', { lat: 'x' }, [1], [45, 6, 1], [45.1, 6, 2]] })), true);
    assert.equal(store.getState().rawCoords.length, 2, 'only the two complete points remain ([1] has no longitude)');
    assert.equal(createStore().loadPayload(rawPayload({ t: 'x', coords: [[45, 6, 1], [45, 6, 1]] })), false);
  });
});

describe('Robustness: GPS Position Glitches', () => {
  const track = n => Array.from({ length: n }, (_, i) => ({ lat: 45 + i * 0.001, lon: 6, ele: 500 }));

  it('drops a single fix that teleports across the globe and back', () => {
    const coords = track(100);
    coords[50] = { lat: -45, lon: -174, ele: 500 };
    const { state } = loadAndRenderAll(coords);
    assert.ok(state.stats.totalDist < 12000, `distance ${Math.round(state.stats.totalDist)} m`);
    assert.equal(state.rawCoords.length, 99);
  });

  it('drops a short run of glitched fixes', () => {
    const coords = track(100);
    for (let i = 40; i < 44; i++) coords[i] = { lat: 10 + i * 0.001, lon: 20, ele: 500 };
    assert.equal(dropPositionSpikes(coords).length, 96);
  });

  it('drops a bad first fix', () => {
    const coords = [{ lat: 0, lon: 0, ele: 0 }, ...track(50)];
    const out = dropPositionSpikes(coords);
    assert.equal(out.length, 50);
    assert.equal(out[0].lat, 45);
  });

  it('keeps a genuine gap that does not come back (ferry / joined tracks)', () => {
    const coords = [...track(50), ...track(50).map(c => ({ ...c, lon: 6.5 }))];
    assert.equal(dropPositionSpikes(coords).length, 100);
  });

  it('leaves normal and synthetic-distance tracks unchanged', () => {
    const coords = track(200);
    assert.deepEqual(dropPositionSpikes(coords), coords);
    const synthetic = Array.from({ length: 10 }, (_, i) => ({ dist: i * 1e6, lat: 0, lon: 0, ele: 1 }));
    assert.equal(dropPositionSpikes(synthetic), synthetic);
  });
});

describe('Robustness: Input Size Limits', () => {
  it('thins huge tracks to MAX_TRACK_POINTS keeping elevation extremes', () => {
    const coords = Array.from({ length: 400000 }, (_, i) => ({ lat: 45 + i * 1e-5, lon: 6, ele: i === 123457 ? 2999 : 500 + 300 * Math.sin(i / 9000) }));
    const t0 = Date.now();
    const store = createStore();
    store.setTrack({ title: 'big', coords });
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(store.getState().rawCoords.length, MAX_TRACK_POINTS);
    assert.ok(store.getState().rawCoords.some(c => c.ele === 2999), 'summit point survives thinning');
  });

  it('caps imported waypoints so matching stays fast', () => {
    const coords = Array.from({ length: 50000 }, (_, i) => ({ lat: 45 + i * 2e-5, lon: 6, ele: 500 }));
    const rawWaypoints = Array.from({ length: 10000 }, (_, i) => ({ lat: 45 + i * 1e-4, lon: 6, name: 'W' + i, sym: '', desc: '', typeStr: '' }));
    const t0 = Date.now();
    const store = createStore();
    store.setTrack({ title: 'x', coords, rawWaypoints });
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    assert.ok(store.getState().waypoints.length <= MAX_IMPORTED_WAYPOINTS);
  });

  it('caps title and label lengths', () => {
    const store = createStore();
    store.setTrack({
      title: 'T'.repeat(1e6),
      coords: [[45, 6, 1], [45.01, 6, 2], [45.02, 6, 3]],
      rawWaypoints: [{ lat: 45.01, lon: 6, name: 'N'.repeat(1e5), sym: '', desc: 'D'.repeat(1e5), typeStr: '' }]
    });
    assert.equal(store.getState().settings.title.length, MAX_TITLE_CHARS);
    assert.ok(store.getState().rawWaypoints[0].name.length <= MAX_LABEL_CHARS);
    store.updateSettings({ title: 'x'.repeat(5000) });
    assert.equal(store.getState().settings.title.length, MAX_TITLE_CHARS);
    assert.equal(store.addWaypoint(100, 'feed', 'L'.repeat(5000)).label.length, MAX_LABEL_CHARS);
  });

  it('refuses files above MAX_FILE_BYTES before reading them', () => {
    const dom = installStubDocument();
    const prevReader = globalThis.FileReader;
    let read = false;
    globalThis.FileReader = class { readAsText() { read = true; } readAsArrayBuffer() { read = true; } };
    try {
      handleRouteFile({ name: 'huge.gpx', size: MAX_FILE_BYTES + 1 }, createStore());
    } finally {
      globalThis.FileReader = prevReader;
      dom.restore();
    }
    assert.equal(read, false);
  });
});

describe('Robustness: Saved Fuel Plans', () => {
  const coords = Array.from({ length: 300 }, (_, i) => ({ lat: 45 + i * 0.0009, lon: 6, ele: 400 + 500 * Math.max(0, Math.sin(i / 40)) }));
  let storage;
  let prevDescriptor;

  /** Installs an in-memory localStorage for the duration of fn. */
  function withStorage(fn) {
    storage = new Map();
    prevDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) }
    });
    try {
      return fn();
    } finally {
      if (prevDescriptor) Object.defineProperty(globalThis, 'localStorage', prevDescriptor);
      else delete globalThis.localStorage;
    }
  }

  /** Loads the route once to learn its storage key, then overwrites the saved plan with `value`. */
  function loadWithSavedPlan(value) {
    createStore().setTrack({ title: 'Saved', coords });
    const key = [...storage.keys()].find(k => k.startsWith('stemprofile_fuel_'));
    storage.set(key, value);
    const store = createStore();
    store.setTrack({ title: 'Saved', coords });
    return store.getState().fueling;
  }

  it('keeps a hand-edited plan when the sticker is renamed and the file reloaded', () => withStorage(() => {
    const first = createStore();
    first.setTrack({ title: 'Saved', coords });
    first.updateSettings({ title: 'Renamed stage' });
    first.addFuelItem({ distM: 1234, type: 'bar', name: 'Renamed plan bar' });
    const again = createStore();
    again.setTrack({ title: 'Saved', coords });
    assert.ok(again.getState().fueling.items.some(it => it.name === 'Renamed plan bar'));
    assert.equal([...storage.keys()].filter(k => k.startsWith('stemprofile_fuel_')).length, 1, 'one plan per route');
  }));

  it('falls back to a fresh plan for structurally broken entries', () => withStorage(() => {
    for (const bad of ['{"items":"abc"}', 'not json', '{"items":[]}', 'null', '{"items":[null, 5, "x"]}']) {
      const fueling = loadWithSavedPlan(bad);
      assert.ok(Array.isArray(fueling.items) && fueling.items.length > 0, `fresh plan for ${bad}`);
      assert.equal(fueling.customized, false);
    }
  }));

  it('cleans individual fields of a saved plan', () => withStorage(() => {
    const fueling = loadWithSavedPlan(JSON.stringify({
      customized: true,
      avgSpeedKmh: 1e9,
      pacingMode: '<script>',
      productDefaults: { gelCarbs: 'lots', bottleFluidMl: -5 },
      items: [
        { id: '"><img src=x>', distM: 2000, type: '<b>', name: 'N'.repeat(1e5), carbsG: 1e9, fluidMl: NaN },
        { id: 'ok-1', distM: NaN, type: 'gel' },
        { id: 'ok-2', distM: 1e12, type: 'gel' }
      ]
    }));
    assert.equal(fueling.items.length, 1);
    const [it] = fueling.items;
    assert.match(it.id, /^[\w-]+$/);
    assert.equal(it.type, 'gel');
    assert.equal(it.name.length, 100);
    assert.equal(it.carbsG, 500);
    assert.equal(it.fluidMl, 0);
    assert.ok(Number.isFinite(it.timeSec), 'item is re-timed');
    assert.equal(fueling.avgSpeedKmh, 60);
    assert.equal(fueling.pacingMode, 'terrain');
    assert.equal(fueling.productDefaults.gelCarbs, 25);
    assert.equal(fueling.productDefaults.bottleFluidMl, 0);
  }));

  it('still restores a valid customized plan', () => withStorage(() => {
    const first = createStore();
    first.setTrack({ title: 'Saved', coords });
    first.addFuelItem({ distM: 12345, type: 'bar', name: 'My Bar', carbsG: 33 });
    const second = createStore();
    second.setTrack({ title: 'Saved', coords });
    const mine = second.getState().fueling.items.find(i => i.name === 'My Bar');
    assert.ok(mine && mine.carbsG === 33 && mine.distM === 12345);
    assert.equal(second.getState().fueling.customized, true);
  }));
});

describe('Robustness: XML Entity Attacks', () => {
  const trk = '<trk><trkseg><trkpt lat="45" lon="6"><ele>1</ele></trkpt><trkpt lat="45.01" lon="6"><ele>2</ele></trkpt></trkseg></trk>';

  it('rejects billion-laughs entity expansion in GPX', () => {
    const lol = '<?xml version="1.0"?><!DOCTYPE gpx [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>' +
      `<gpx><metadata><name>&b;</name></metadata>${trk}</gpx>`;
    assert.throws(() => parseRouteFile(lol, 'a.gpx'), /DOCTYPE or ENTITY/);
  });

  it('rejects external entities in TCX', () => {
    const xxe = '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY ext SYSTEM "file:///etc/passwd">]><TrainingCenterDatabase>&ext;</TrainingCenterDatabase>';
    assert.throws(() => parseRouteFile(xxe, 'a.tcx'), /DOCTYPE or ENTITY/);
  });

  it('still parses ordinary GPX', () => {
    assert.equal(parseRouteFile(`<?xml version="1.0"?><gpx>${trk}</gpx>`, 'a.gpx').coords.length, 2);
  });
});

describe('Robustness: Content Security Policy', () => {
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(repo, 'index.html'), 'utf8');
  const csp = (html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/) || [])[1] || '';

  it('declares a restrictive policy', () => {
    for (const directive of ["default-src 'none'", "script-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"]) {
      assert.ok(csp.includes(directive), `CSP must include ${directive}`);
    }
    assert.ok(!/script-src[^;]*'unsafe-(inline|eval)'/.test(csp), 'scripts must not allow unsafe-inline / unsafe-eval');
  });

  it('writes raw HTML only through js/ui/html.js (setHTML)', () => {
    const offenders = [];
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return walk(p);
      if (!p.endsWith('.js') || p.endsWith(path.join('ui', 'html.js'))) return;
      fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
        if (/\.(?:inner|outer)HTML\s*=(?!=)|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(line)) {
          offenders.push(`${path.relative(repo, p)}:${i + 1}`);
        }
      });
    });
    walk(path.join(repo, 'js'));
    assert.deepEqual(offenders, [], 'use setHTML() from js/ui/html.js instead');
  });

  it('keeps the page compatible with script-src self (no inline scripts, handlers or eval)', () => {
    // The only inline script allowed is the generated import map, pinned by its CSP hash (see test/assets.test.js)
    const inline = html.match(/<script(?![^>]*\ssrc=)[^>]*>/g) || [];
    assert.deepEqual(inline, ['<script type="importmap">'], 'no inline <script> blocks except the import map');
    const jsFiles = [];
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).forEach(e => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) jsFiles.push(p);
    });
    walk(path.join(repo, 'js'));
    for (const file of [path.join(repo, 'index.html'), ...jsFiles]) {
      const src = fs.readFileSync(file, 'utf8');
      assert.ok(!/\son[a-z]+\s*=\s*["']/.test(src), `inline event handler attribute in ${path.relative(repo, file)}`);
      assert.ok(!/\beval\(|new Function\(/.test(src), `eval / new Function in ${path.relative(repo, file)}`);
    }
  });
});

describe('Robustness: Malformed Files & Hostile Payloads', () => {
  /** Asserts parsing fails with a plain user-facing Error, not a crash (TypeError, RangeError, ...). */
  function assertCleanError(fn) {
    assert.throws(fn, err => err.constructor === Error && typeof err.message === 'string' && err.message.length > 0);
  }

  const fitHeader = dataSize => {
    const b = new Uint8Array(14);
    b.set([14, 0x10, 0, 0, dataSize & 0xff, (dataSize >> 8) & 0xff, (dataSize >> 16) & 0xff, (dataSize >>> 24) & 0xff, 0x2e, 0x46, 0x49, 0x54, 0, 0]);
    return b;
  };

  it('GPX: non-XML, empty and coordinate-less files fail cleanly', () => {
    assertCleanError(() => parseRouteFile('hello world', 'a.gpx'));
    assertCleanError(() => parseRouteFile('', 'a.gpx'));
    assertCleanError(() => parseRouteFile('<?xml version="1.0"?><gpx><trk><trkseg><trkpt lat="abc" lon="6"/></trkseg></trk></gpx>', 'a.gpx'));
  });

  it('FIT: random bytes, absurd data size and truncation fail cleanly', () => {
    const random = new Uint8Array(4000);
    for (let i = 0; i < random.length; i++) random[i] = (i * 7919) % 256;
    random.set(fitHeader(3986));
    assertCleanError(() => parseRouteFile(random.buffer, 'a.fit'));

    const huge = new Uint8Array(64);
    huge.set(fitHeader(0x7fffffff));
    assertCleanError(() => parseRouteFile(huge.buffer, 'a.fit'));

    const truncated = new Uint8Array(20);
    truncated.set(fitHeader(6));
    truncated.set([0x40, 0, 0, 20, 0, 9], 14);
    assertCleanError(() => parseRouteFile(truncated.buffer, 'a.fit'));
  });

  it('binary links with absurd varint deltas are rejected', async () => {
    const huge = [0xff, 0xff, 0xff, 0xff, 0x0f];
    const bytes = new Uint8Array([4, 0, 0, 0, 10, 0, 100, 3, ...huge, 2, ...huge, 2, 0, 0, 110, 35, 3, 232, 7, 0, /* climbs: */ 0, 0, /* waypoints: */ 0, /* fuel section: */ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const payload = await deserializeHashToState('#stage=' + await compressPayload(bytes));
    assert.equal(createStore().loadPayload(payload), false);
  });

  it('payloads with __proto__ keys cannot pollute Object.prototype', () => {
    const json = '{"t":"x","coords":[[45,6,1],[45.1,6,2]],"s":{"__proto__":{"polluted":1}},"w":[{"__proto__":{"isAdmin":1},"distM":5,"type":"feed"}]}';
    createStore().loadPayload(rawPayload(JSON.parse(json)));
    assert.equal(({}).polluted, undefined);
    assert.equal(({}).isAdmin, undefined);
  });
});

/** In-memory Storage with an optional byte quota (throws like browsers when full). */
function memoryStorage(quotaChars = Infinity) {
  const map = new Map();
  const used = () => [...map].reduce((n, [k, v]) => n + k.length + v.length, 0);
  return {
    map,
    get length() { return map.size; },
    key: i => [...map.keys()][i] ?? null,
    getItem: k => (map.has(k) ? map.get(k) : null),
    removeItem: k => { map.delete(k); },
    setItem(k, v) {
      const prev = map.get(k);
      map.set(k, String(v));
      if (used() > quotaChars) {
        if (prev === undefined) map.delete(k); else map.set(k, prev);
        throw new Error('QuotaExceededError');
      }
    }
  };
}

describe('Robustness: Plan Storage Bounds', () => {
  it('keeps only the most recently used MAX_SAVED_PLANS plans', () => {
    const storage = memoryStorage();
    for (let i = 0; i < 25; i++) savePlan(`stemprofile_fuel_r${i}`, { items: [i] }, storage);
    const index = JSON.parse(storage.getItem(PLAN_INDEX_KEY));
    assert.equal(index.length, MAX_SAVED_PLANS);
    assert.equal(index[0], 'stemprofile_fuel_r24');
    assert.equal(storage.getItem('stemprofile_fuel_r0'), null, 'oldest plan evicted');
    assert.ok(storage.getItem('stemprofile_fuel_r5'));
  });

  it('loading a plan marks it recently used', () => {
    const storage = memoryStorage();
    for (let i = 0; i < 3; i++) savePlan(`stemprofile_fuel_r${i}`, { i }, storage);
    assert.deepEqual(loadPlan('stemprofile_fuel_r0', storage), { i: 0 });
    assert.equal(JSON.parse(storage.getItem(PLAN_INDEX_KEY))[0], 'stemprofile_fuel_r0');
  });

  it('evicts old plans and retries when storage is full', () => {
    const storage = memoryStorage(600);
    for (let i = 0; i < 4; i++) assert.equal(savePlan(`stemprofile_fuel_r${i}`, { pad: 'x'.repeat(100) }, storage), true);
    assert.equal(savePlan('stemprofile_fuel_big', { pad: 'y'.repeat(250) }, storage), true);
    assert.ok(storage.getItem('stemprofile_fuel_big'));
    assert.equal(storage.getItem('stemprofile_fuel_r0'), null, 'least recently used plan made room');
  });

  it('gives up cleanly when a single plan cannot fit', () => {
    assert.equal(savePlan('stemprofile_fuel_huge', { pad: 'z'.repeat(5000) }, memoryStorage(100)), false);
  });

  it('adopts plans saved before the index existed', () => {
    const storage = memoryStorage();
    storage.setItem('stemprofile_fuel_old_1000', '{"items":[]}');
    savePlan('stemprofile_fuel_new_2000', { items: [] }, storage);
    assert.deepEqual(JSON.parse(storage.getItem(PLAN_INDEX_KEY)), ['stemprofile_fuel_new_2000', 'stemprofile_fuel_old_1000']);
  });
});

describe('Robustness: Concurrent Loads', () => {
  it('applies only the most recently opened file when reads finish out of order', () => {
    const dom = installStubDocument();
    const prevReader = globalThis.FileReader;
    const readers = [];
    globalThis.FileReader = class { constructor() { readers.push(this); } readAsText() {} readAsArrayBuffer() {} };
    const gpx = name => `<?xml version="1.0"?><gpx><metadata><name>${name}</name></metadata><trk><trkseg>` +
      '<trkpt lat="45" lon="6"><ele>1</ele></trkpt><trkpt lat="45.01" lon="6"><ele>2</ele></trkpt></trkseg></trk></gpx>';
    try {
      const store = createStore();
      handleRouteFile({ name: 'first.gpx', size: 100 }, store);
      handleRouteFile({ name: 'second.gpx', size: 100 }, store);
      readers[1].onload({ target: { result: gpx('Second') } });
      readers[0].onload({ target: { result: gpx('First') } }); // slow, stale read finishes last
      assert.equal(store.getState().settings.title, 'Second');
    } finally {
      globalThis.FileReader = prevReader;
      dom.restore();
    }
  });
});

describe('Privacy: Share Links', () => {
  it('share links carry distance and elevation only, never GPS positions', async () => {
    const home = { lat: 47.36912, lon: 8.53842 };
    const coords = Array.from({ length: 400 }, (_, i) => ({ lat: home.lat + i * 0.0005, lon: home.lon + i * 0.0003, ele: 400 + i }));
    const store = createStore();
    store.setTrack({ title: 'Home loop', coords });
    store.addWaypoint(5000, 'feed', 'Cafe');
    const payload = await deserializeHashToState(await serializeStateToHash(store.getState()));
    assert.ok(payload.coords.every(c => c.lon === 0), 'longitude is never encoded');
    assert.ok(payload.coords.every(c => Math.abs(c.lat - home.lat) > 1), 'latitude is a synthetic distance placeholder');
    assert.ok(payload.waypoints.every(w => w.lat === undefined && w.lon === undefined), 'waypoints carry no positions');
  });
});

describe('Robustness: Fuzzer-Found Hangs (regressions)', () => {
  // Mutated FIT file found by test/fuzz.test.js (FUZZ_SEED=1, FIT mutant #2246): a corrupted fix
  // makes a 4,173 km route on which the fuel planner's cadence loop never advanced.
  const FIT_2246 = [
  'DiBACI0FAAAuRklUAABAAAAfAAEFIAcARnV6egAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBAAAUAAMABIUBBIUCAoQBAAAA',
  'IERERASIEwE1XQAg33JEBDcUAWq6ACB5oUQE5RQBnxcBIBTQRASTFQHUdAEgrv5EBD8WAQnSASBJLUUE6hYBPi8CIONbRQSSFwFz',
  'jAIgfopFBDgYAafpAiAYuUUE2xgB3EYHILLnRQR6GQERpAMgTRZGBBYaAUYBBCDnREYErRoBe14EIIJzRgRAGwGwuwQgHKJGBM4b',
  'AeUYBSC30EYEVxwBGnYFIFH/RgTaHAFP0wUg7C1HBFcdAYQwBiCGXEcEzR0BuY0GICGLRwQ+HgHu6gYgu7lHBKceASNIByBW6EcE',
  'CR8BWKUHIPAWSARkHwGMAgggikVIBLcfAcFfCCAldEgEAyAB9rwIIL+iSARGIAErGgkgWtFIBIEgAWB3CSD0/0gEtCABldQJII8u',
  'SQTfIAHKMQogKV1JBAEhAf+OCiDEi0kEGiEBNOwKIF66SQQrIQFpSQsg+ehJBDMhAZ6mCyCTF0oEMyEB0wMMIC5GSgQpIQEIYQwg',
  'yHRKBBchAT2+DCBjo0oE/CABcRsNIP3RSgTYIAGmeA0glwBLBKwgAdvVDSAyL0sEeCABEDMOIMxdSwQ7IAFFkA4gZ4xLBPcfAXrt',
  'DiABu0sEqh8Br0oPIJzpSwRVHwHkpw8gNhhMBPkeARkFECDRRkwElh4BTmIQIGt1TAQrHgGDvxAgBqRMBLodAbgcESCg0kwEQh0B',
  '7XkRIDsBTQTEHAEi1xEg1S9NBEAcAVY0EiBwXk0EtxsBi5ESIAqNTQQoGwHA7hIgpLtNBJQaAfVLEyA/6k0E/BkBKqkTINkYTgRg',
  'GQFfBhQOdk4EHBgBycAUIKmkTgR2FwH+HRUgQ9NOBM0WATN7FSDeAU8EIhYBaNgVIHgwTwR2FQGdNRYgE19PBMgUAdKSFiCtjU8E',
  'GhQBB/AWIEi8TwSIEwE7TRcg4upPBIgTAXCqFyB8GVAEiBMBpQcYIBdIUASIEwHaZBggsXZQBIgTAQ/CGCBMpVAEiBMBRB8ZIObT',
  'UASIEwF5fBkggQJRBIgTAa7ZGSAbMVEEiBMB4zYaILZfUQSIEwEYlBogUI5RBIgTAU3xGiDrvFEEiBMBgk4bIIXrUQSIEwG3qxsg',
  'IBpSBIgTAewIHCC6SFIEiBMBIGYcIFV3UgSIEwFVwxwg76VSBIgTAYogHSCJ1FIEiBMBv30dICQDUwSIEwH02h0gvjFTBIgTASk4',
  'HiBZYFMEiBMBXpUeIPOOUwSIEwGT8h4gjr1TBIgTAchPHyAo7FMEiBMB/awfIMMaVASIEwEyCiAgXUlUBIgTAWdnICD4d1QEiBMB',
  'nMQgIJKmVASIEwHRISEgLdVUBIgTAQZ/ISDHA1UEiBMBOtwhIGEyVQSIEwFvOSIg/GBVBIgTAaSWIiCWj1UEiBMB2fMiIDG+VQSI',
  'EwEOUSMgy+xVBIgTAUOuIyBmG1YEiBMBeAskIABKVgSIEwGtaCQgm3hWBIgTAeLFJCA1p1YEiBMBFyMlINDVVgSIEwFMgCUgagRX',
  'BIgTAYHdJSAFM1cEiBMBtjomIJ9hVwSIEwHrlyYgOpBXBIgTAR/1JiDUvlcEiBMBVFInIG7tVwSIEwGJrycgCRxYBIgTAb4MKCCj',
  'SlgEiBMB82koID55WASIEwEoxygg2KdYBIgTAV0kKSBzOyogQmJZBIgTATGZKiDdkFkEiBMBZvYqIHe/WQSIEwGbUysgku5ZBIgT',
  'QgAAIAAEAgSFAwSFBQEABhAHAlY0EiBwXk0EAVN1bW1pdAAAAAAAAAAAAAA='
].join('');

  it('fuel planning terminates on the corrupted FIT route', () => {
    const buffer = Uint8Array.from(Buffer.from(FIT_2246, 'base64')).buffer;
    const t0 = Date.now();
    const { title, coords, rawWaypoints } = parseRouteFile(buffer, 'fuzz-2246.fit');
    const store = createStore();
    store.setTrack({ title, coords, rawWaypoints });
    assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
    assert.ok(store.getState().fueling.items.length > 0);
  });

  it('links with decreasing or out-of-range distances are rejected', () => {
    const source = createStore();
    source.setTrack({ title: '', coords: routeCoords });
    const valid = serializeBinaryState(source.getState());
    // Layout: [5, titleLen=0, totalD(3), then zigzag varints: nPts, (deltaD, deltaE) per point...]
    let off = 5;
    const readVarint = () => { let r = 0, shift = 0, b; do { b = valid[off++]; r |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80); return (r >>> 1) ^ -(r & 1); };
    const nPts = readVarint();
    const deltas = [];
    for (let i = 0; i < nPts; i++) deltas.push([readVarint(), readVarint()]);
    const rest = valid.slice(off);
    const varint = n => { let v = ((n << 1) ^ (n >> 31)) >>> 0; const out = []; while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; } out.push(v); return out; };
    const rebuild = (ds, count = ds.length) => new Uint8Array([...valid.slice(0, 5), ...varint(count), ...ds.flatMap(([d, e]) => [...varint(d), ...varint(e)]), ...rest]);

    assert.ok(deserializeBinaryState(rebuild(deltas)), 'untampered profile still decodes');
    const backwards = deltas.map((d, i) => (i === 2 ? [-d[0], d[1]] : d));
    assert.equal(deserializeBinaryState(rebuild(backwards)), null, 'distance going backwards');
    const tooFar = deltas.map((d, i) => (i === 2 ? [0x3fffffff, d[1]] : d));
    assert.equal(deserializeBinaryState(rebuild(tooFar)), null, 'distance beyond the 3-byte field');
    for (const count of [-1, 0, 1, 0x3fffffff]) {
      assert.equal(deserializeBinaryState(rebuild(deltas, count)), null, `a profile of ${count} points`);
    }
    const flood = [...deltas, ...Array.from({ length: 5000 }, () => [0, 1])];
    assert.equal(deserializeBinaryState(rebuild(flood)), null, 'more points than any real link has');
  });

  it('a link for the longest distance the format allows is rebuilt with bounded work', () => {
    const points = [{ dist: 0, ele: 0 }, { dist: 16_777_000, ele: 100 }];
    const payload = deserializeBinaryState(serializeBinaryState({ title: '', points, settings: {}, waypoints: [] }));
    assert.ok(payload.coords.length <= MAX_SHARED_POINTS, `${payload.coords.length} points`);
    assert.equal(createStore().loadPayload(payload), false, 'longer than any accepted route');
  });

  it('a crafted smoothing level or cue position in a link cannot break the route', () => {
    const coords = Array.from({ length: 200 }, (_, i) => ({ dist: i * 50, ele: 300 + 50 * Math.sin(i / 10) }));
    for (const bakedSmoothing of [NaN, Infinity, -5, 1e9, '7', null, {}]) {
      const store = createStore();
      const waypoints = [{ distM: 1e12, type: 'feed', label: 'far' }, { distM: -50, type: 'feed', label: 'before' }];
      assert.equal(store.loadPayload({ ...rawPayload({ t: 'x', coords, s: {}, w: waypoints }), bakedSmoothing }), true);
      const s = store.getState();
      assert.ok(s.points.every(p => Number.isFinite(p.smoothEle) && Number.isFinite(p.grade)), `bakedSmoothing ${bakedSmoothing}`);
      const svg = renderProfileSVG({ points: s.points, stats: s.stats, climbs: s.climbs, blocks: s.blocks, waypoints: s.waypoints, settings: s.settings });
      assert.ok(!/NaN|Infinity/.test(typeof svg === 'string' ? svg : JSON.stringify(svg)));
    }
  });

  it('rejects routes longer than MAX_ROUTE_KM', () => {
    // Zigzag between two far-apart points: no single "glitch" to remove, but ~400,000 km in total
    const coords = Array.from({ length: 40 }, (_, i) => (i % 2 ? { lat: 45, lon: 6, ele: 1 } : { lat: -45, lon: -174, ele: 1 }));
    assert.throws(() => createStore().setTrack({ title: 'z', coords }), new RegExp(`longer than ${MAX_ROUTE_KM.toLocaleString('en')} km`));
  });
});

describe('Performance Budgets: Worst Case the Limits Allow', () => {
  // 100k points (the thinning cap), ~2,000 km sawtooth with ~200 climbs, 500 waypoints (the import cap),
  // then the most expensive settings the clamps allow. Budgets are ~4x local timings to absorb slow CI runners.
  const coords = Array.from({ length: 100000 }, (_, i) => ({ lat: 45 + i * 0.00018, lon: 6, ele: 300 + 400 * Math.abs(((i % 500) / 250) - 1) }));
  const rawWaypoints = Array.from({ length: 500 }, (_, i) => ({ lat: 45 + i * 0.036, lon: 6, name: 'Feed ' + i, sym: 'Food', desc: '', typeStr: '' }));
  const timed = fn => { const t0 = Date.now(); const value = fn(); return { value, ms: Date.now() - t0 }; };
  const store = createStore();

  it('loads the worst-case route within budget', () => {
    const { ms } = timed(() => store.setTrack({ title: 'Worst', coords, rawWaypoints }));
    assert.ok(ms < 5000, `setTrack took ${ms} ms`);
    assert.ok(store.getState().climbs.length > MAX_DETAIL_CLIMBS, 'fixture must exceed the climb cap');
  });

  it('renders every sticker kind at the most expensive settings within budget', () => {
    timed(() => store.updateSettings({ blockSizeM: 50, widthMm: 400, heightMm: 200, printCopies: 16 }, true));
    const s = store.getState();
    let profileChars = 0;
    for (const [name, fn, maxMs, maxChars] of [
      ['profile', () => renderProfileSVG(s), 1500, 6e6],
      ['fueling', () => renderFuelingSVG(s), 500, 1e6]
    ]) {
      const { value, ms } = timed(fn);
      assert.ok(ms < maxMs, `${name} took ${ms} ms`);
      assert.ok(value.length < maxChars, `${name} is ${value.length} chars`);
      if (name === 'profile') profileChars = value.length;
    }
    // The sheet holds `copies` stickers, so it scales with copies; it must render each sticker once
    const sheet = timed(() => generatePrintSheetMarkup(s));
    assert.ok(sheet.ms < 1500, `print sheet took ${sheet.ms} ms`);
    assert.ok(sheet.value.html.length < sheet.value.count * profileChars * 1.1 + 50000, 'no growth beyond copies x sticker');
  });

  it('builds and opens a share link within budget', () => {
    const sender = createStore(); // its own route, so the test also works when run alone
    sender.setTrack({ title: 'Worst', coords, rawWaypoints });
    const { value: link, ms } = timed(() => serializeBinaryState(sender.getState()));
    assert.ok(ms < 2000, `building the link took ${ms} ms`);
    const opened = timed(() => createStore().loadPayload(deserializeBinaryState(link)));
    assert.equal(opened.value, true);
    assert.ok(opened.ms < 3000, `opening the link took ${opened.ms} ms`);
  });

  it('caps climb detail at MAX_DETAIL_CLIMBS cards within budget', () => {
    store.setClimbDetail(true);
    const s = store.getState();
    assert.ok(getEligibleDetailClimbs(s).length > MAX_DETAIL_CLIMBS);
    const { value, ms } = timed(() => renderClimbDetailStackSVG(s));
    assert.equal(value.count, MAX_DETAIL_CLIMBS);
    assert.ok(ms < 1500, `climb stack took ${ms} ms`);
    const sheet = timed(() => generatePrintSheetMarkup(s));
    assert.ok(sheet.value.count <= MAX_PRINT_CELLS && sheet.ms < 1500);
  });
});

describe('Robustness: Offline Cache Tampering', () => {
  // GitHub Pages serves every project of an account from one origin, and the Cache API is shared by the
  // whole origin. Another page there can overwrite our cached files; sw.js must never serve such an entry.
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const swSource = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  const BASE = 'https://dwaltsch.github.io/stemprofile/';

  /** The deployed bytes for a URL under BASE, or null (404). */
  function deployed(href) {
    const u = new URL(href);
    if (!u.href.startsWith(BASE)) return null;
    let rel = u.pathname.slice(new URL(BASE).pathname.length);
    if (rel === '' || rel.endsWith('/')) rel += 'index.html';
    const file = path.join(root, rel);
    return fs.existsSync(file) ? fs.readFileSync(file) : null;
  }

  /** Loads sw.js into a sandbox with an in-memory Cache API and a fake network. */
  async function bootWorker({ network = deployed } = {}) {
    const stores = new Map();
    const openCache = name => {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      const key = r => (typeof r === 'string' ? r : r.url);
      return {
        match: async r => { const hit = store.get(key(r)); return hit ? hit.clone() : undefined; },
        put: async (r, res) => { store.set(key(r), res.clone()); },
        addAll: async urls => { for (const u of urls) store.set(new URL(u, BASE).href, await sandbox.fetch(new URL(u, BASE).href)); },
        delete: async r => store.delete(key(r)),
        keys: async () => [...store.keys()]
      };
    };
    const state = { online: true, fetched: [] };
    const handlers = {};
    const self = {
      location: new URL(`${BASE}sw.js`),
      addEventListener: (type, fn) => { handlers[type] = fn; },
      skipWaiting: async () => {},
      clients: { claim: async () => {} }
    };
    const sandbox = {
      self,
      URL, Response, crypto: globalThis.crypto,
      caches: {
        open: async name => openCache(name),
        keys: async () => [...stores.keys()],
        delete: async name => stores.delete(name)
      },
      fetch: async (r) => {
        const url = typeof r === 'string' ? r : r.url;
        state.fetched.push(url);
        if (!state.online) throw new TypeError('Failed to fetch');
        const body = network(url);
        return body ? new Response(body, { status: 200 }) : new Response('not found', { status: 404 });
      }
    };
    vm.runInNewContext(swSource, sandbox);
    const run = (type, extra) => {
      let pending = null;
      const event = { ...extra, waitUntil: p => { pending = p; }, respondWith: p => { pending = p; } };
      handlers[type](event);
      return pending;
    };
    const request = (rel, mode = 'no-cors') => run('fetch', { request: { method: 'GET', url: new URL(rel, BASE).href, mode } });
    const cacheName = [...swSource.matchAll(/const CACHE_VERSION = '(\w+)'/g)].map(m => `stemprofile-${m[1]}`)[0];
    return { state, stores, run, request, cache: () => openCache(cacheName) };
  }

  const appUrl = () => {
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    return html.match(/src="(js\/app\.js\?v=[0-9a-f]{10})"/)[1];
  };
  const text = async res => Buffer.from(await res.arrayBuffer()).toString('utf8');
  const EVIL = 'document.title = "pwned";';

  it('precaches and verifies every file on install', async () => {
    const w = await bootWorker();
    await w.run('install');
    const keys = await w.cache().keys();
    assert.ok(keys.length > 60, `${keys.length} files cached`);
    assert.ok(keys.includes(new URL(appUrl(), BASE).href));
  });

  it('refuses a cached module another same-origin page overwrote, and repairs the cache', async () => {
    const w = await bootWorker();
    await w.run('install');
    const url = new URL(appUrl(), BASE).href;
    const original = await text(await (await w.cache()).match(url));
    // What /evil/ did in the proof of concept: prepend a payload to the cached app.js
    await w.cache().put(url, new Response(EVIL + original, { headers: { 'Content-Type': 'text/javascript' } }));
    w.state.fetched.length = 0;
    const served = await text(await w.request(appUrl()));
    assert.ok(!served.includes(EVIL), 'tampered copy served');
    assert.equal(served, original);
    assert.deepEqual(w.state.fetched, [url], 'fell back to the network');
    assert.equal(await text(await w.cache().match(url)), original, 'cache repaired with the intact copy');
  });

  it('serves an intact cached module without touching the network', async () => {
    const w = await bootWorker();
    await w.run('install');
    w.state.fetched.length = 0;
    w.state.online = false;
    assert.ok((await text(await w.request(appUrl()))).length > 0);
    assert.deepEqual(w.state.fetched, []);
  });

  it('offline, a tampered page or module is not served (the request fails instead)', async () => {
    const w = await bootWorker();
    await w.run('install');
    await w.cache().put(BASE, new Response(`<script>${EVIL}</script>`));
    await w.cache().put(new URL(appUrl(), BASE).href, new Response(EVIL));
    w.state.online = false;
    await assert.rejects(w.request('./?shared', 'navigate'));
    await assert.rejects(w.request(appUrl()));
    assert.equal(await w.cache().match(BASE), undefined, 'tampered page evicted');
  });

  it('offline, the intact app shell still loads for share links', async () => {
    const w = await bootWorker();
    await w.run('install');
    w.state.online = false;
    const page = await text(await w.request('./?v4=abc', 'navigate'));
    assert.ok(page.includes('<title>StemProfile'));
  });

  it('a forged entry under a URL the worker does not know is never served or cached', async () => {
    const w = await bootWorker();
    await w.run('install');
    const forged = new URL('./js/app.js?v=0000000000', BASE).href;
    await w.cache().put(forged, new Response(EVIL));
    w.state.online = false;
    await assert.rejects(w.request('./js/app.js?v=0000000000'));
    w.state.online = true;
    await w.request('./js/app.js?v=0000000000');
    assert.equal(await w.cache().match(forged), undefined);
  });

  it('install fails (keeping the old worker) when the network returns a different file', async () => {
    const w = await bootWorker({ network: url => (url.includes('/js/app.js') ? Buffer.from(EVIL) : deployed(url)) });
    await assert.rejects(w.run('install'), /integrity mismatch/);
  });
});
