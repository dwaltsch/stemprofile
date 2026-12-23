import './helpers/dom-shim.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FUELING_CONFIG,
  DEFAULT_FUEL_PRODUCT_DEFAULTS,
  FUEL_PRESETS,
  evaluateGradientAt,
  detectTerrainHazard,
  findNearestSafeWindow,
  formatElapsedSeconds,
  distToElapsedSeconds,
  generateDefaultFuelPlan,
  calculateHourlyIntake
} from '../js/fueling.js';
import { defaultAmountsFor } from '../js/fueling.js';
import { createStore } from '../js/store.js';

describe('Fueling Module: Presets & Config', () => {
  it('defines valid default configuration with 60-80g CHO target', () => {
    assert.strictEqual(DEFAULT_FUELING_CONFIG.targetCarbsPerHour, 75);
    assert.ok(DEFAULT_FUELING_CONFIG.targetCarbsPerHour >= 60 && DEFAULT_FUELING_CONFIG.targetCarbsPerHour <= 80);
    assert.strictEqual(DEFAULT_FUELING_CONFIG.avgSpeedKmh, 25);
    assert.strictEqual(DEFAULT_FUELING_CONFIG.mode, 'km');
    assert.strictEqual(DEFAULT_FUELING_CONFIG.hazardClimbThreshold, 8.5);
    assert.strictEqual(DEFAULT_FUELING_CONFIG.hazardDescentThreshold, -5.0);
  });

  it('defines valid product defaults and excludes any rice cake mentions', () => {
    assert.strictEqual(DEFAULT_FUEL_PRODUCT_DEFAULTS.gelCarbs, 25);
    assert.strictEqual(DEFAULT_FUEL_PRODUCT_DEFAULTS.bottleCarbs, 40);
    assert.strictEqual(DEFAULT_FUEL_PRODUCT_DEFAULTS.bottleFluidMl, 500);
    assert.strictEqual(DEFAULT_FUEL_PRODUCT_DEFAULTS.barCarbs, 35);
    assert.strictEqual(DEFAULT_FUEL_PRODUCT_DEFAULTS.hcGelCarbs, 40);
    assert.strictEqual(DEFAULT_FUEL_PRODUCT_DEFAULTS.caffGelCarbs, 30);

    const presetNames = Object.values(FUEL_PRESETS).map(p => `${p.name} ${p.notes || ''}`).join(' ');
    assert.ok(!presetNames.toLowerCase().includes('rice cake'), 'Rice cake should not be in presets');
  });

  it('provides complete pro cycling nutrition item presets with concise glanceable names', () => {
    assert.ok(FUEL_PRESETS.gel);
    assert.strictEqual(FUEL_PRESETS.gel.name, 'Gel');
    assert.strictEqual(FUEL_PRESETS.gel.carbsG, 25);

    assert.strictEqual(FUEL_PRESETS.gel_high_carb.name, 'HC Gel');
    assert.strictEqual(FUEL_PRESETS.caff_gel.name, 'Caff Gel');

    assert.ok(FUEL_PRESETS.bottle_mix);
    assert.strictEqual(FUEL_PRESETS.bottle_mix.name, 'Carb Mix');
    assert.strictEqual(FUEL_PRESETS.bottle_mix.carbsG, 40);

    assert.strictEqual(FUEL_PRESETS.bottle_super.name, 'Super Mix');
    assert.strictEqual(FUEL_PRESETS.bar.name, 'Bar');
    assert.strictEqual(FUEL_PRESETS.food.name, 'Chews');

    assert.ok(FUEL_PRESETS.feed_zone);
    assert.strictEqual(FUEL_PRESETS.feed_zone.name, 'Feed Zone');
    assert.strictEqual(FUEL_PRESETS.feed_zone.type, 'feed_zone');

    assert.ok(FUEL_PRESETS.water);
    assert.strictEqual(FUEL_PRESETS.water.name, 'Water');
    assert.strictEqual(FUEL_PRESETS.water.carbsG, 0);

    assert.strictEqual(FUEL_PRESETS.salt.name, 'Salt Tab');
  });
});

describe('Fueling Module: Pacing & Time Formatting', () => {
  it('converts distance to elapsed seconds accurately based on speed', () => {
    // 25 km at 25 km/h = 1 hour = 3600 seconds
    const sec = distToElapsedSeconds(25000, 25);
    assert.strictEqual(sec, 3600);

    // 50 km at 25 km/h = 2 hours = 7200 seconds
    assert.strictEqual(distToElapsedSeconds(50000, 25), 7200);

    // 12.5 km at 25 km/h = 30 mins = 1800 seconds
    assert.strictEqual(distToElapsedSeconds(12500, 25), 1800);
  });

  it('formats elapsed seconds into readable HH:MM string', () => {
    assert.strictEqual(formatElapsedSeconds(0), '0:00 h');
    assert.strictEqual(formatElapsedSeconds(1800), '0:30 h');
    assert.strictEqual(formatElapsedSeconds(3600), '1:00 h');
    assert.strictEqual(formatElapsedSeconds(5520), '1:32 h');
    assert.strictEqual(formatElapsedSeconds(7200), '2:00 h');
  });
});

describe('Fueling Module: Terrain Gradient Hazard Evaluation', () => {
  // Synthetic track: 0km to 10km flat, 10km to 15km steep climb (10%), 15km to 20km steep descent (-8%)
  const mockPoints = [
    { dist: 0, smoothEle: 100 },
    { dist: 5000, smoothEle: 100 },
    { dist: 10000, smoothEle: 100 },
    { dist: 15000, smoothEle: 600 },  // 500m climb over 5000m = 10%
    { dist: 20000, smoothEle: 200 }   // 400m drop over 5000m = -8%
  ];

  it('evaluates flat gradients correctly', () => {
    const grade = evaluateGradientAt(mockPoints, 5000, 100);
    assert.strictEqual(grade, 0);
  });

  it('evaluates steep climbing gradient correctly', () => {
    const grade = evaluateGradientAt(mockPoints, 12500, 100);
    assert.strictEqual(grade, 10.0);
  });

  it('evaluates steep descending gradient correctly', () => {
    const grade = evaluateGradientAt(mockPoints, 17500, 100);
    assert.strictEqual(grade, -8.0);
  });

  it('flags steep climb hazard when gradient exceeds 8.5%', () => {
    const hazard = detectTerrainHazard(mockPoints, 12500, []);
    assert.strictEqual(hazard.isHazard, true);
    assert.strictEqual(hazard.type, 'climb');
    assert.strictEqual(hazard.grade, 10.0);
    assert.ok(hazard.message.includes('Steep incline'));
  });

  it('flags fast descent hazard when gradient is below -5.0%', () => {
    const hazard = detectTerrainHazard(mockPoints, 17500, []);
    assert.strictEqual(hazard.isHazard, true);
    assert.strictEqual(hazard.type, 'descent');
    assert.strictEqual(hazard.grade, -8.0);
    assert.ok(hazard.message.includes('Fast descent'));
  });

  it('identifies safe feed zones on flat/moderate terrain', () => {
    const hazard = detectTerrainHazard(mockPoints, 4000, []);
    assert.strictEqual(hazard.isHazard, false);
    assert.strictEqual(hazard.type, 'none');
    assert.ok(hazard.message.includes('Safe feed zone'));
  });

  it('finds nearest safe window before a steep climb', () => {
    // 12000m is inside the 10% climb. Searching backwards should snap to <=10000m (flat)
    const safeD = findNearestSafeWindow(mockPoints, 12000, 3000, 'backward');
    assert.ok(safeD <= 10000, `Expected safeD <= 10000, got ${safeD}`);
    const safeGrade = evaluateGradientAt(mockPoints, safeD, 80);
    assert.ok(safeGrade >= -2.5 && safeGrade <= 5.5);
  });

  it('recognizes long sustained climbs (>=5km) for necessary mid-climb fueling', () => {
    const mockClimbs = [{
      id: 1,
      category: 'Cat 1',
      startKm: 10,
      summitKm: 16,
      lengthKm: 6.0,
      avgGrade: 9.5
    }];

    const hazard = detectTerrainHazard(mockPoints, 13000, mockClimbs);
    assert.strictEqual(hazard.isHazard, true);
    assert.strictEqual(hazard.isLongClimb, true);
    assert.ok(hazard.message.includes('Long climb'));
    assert.ok(hazard.message.includes('mid-climb'));
  });
});

describe('Fueling Module: Default Plan Generation', () => {
  const mockPoints = [
    { dist: 0, smoothEle: 200 },
    { dist: 10000, smoothEle: 200 },
    { dist: 20000, smoothEle: 200 },
    { dist: 30000, smoothEle: 220 },
    { dist: 40000, smoothEle: 240 },
    { dist: 50000, smoothEle: 250 },
    { dist: 60000, smoothEle: 250 }
  ];

  const mockStats = {
    totalDist: 60000,
    elevGain: 250,
    elevLoss: 200,
    minEle: 200,
    maxEle: 250,
    maxGrade: 3.2
  };

  const mockWaypoints = [
    { id: 'w1', distM: 25000, type: 'feed', label: 'Feed Station 1', enabled: true },
    { id: 'w2', distM: 45000, type: 'water', label: 'Water Refill', enabled: true }
  ];

  it('generates a well-balanced default fueling plan for a 60km stage', () => {
    const plan = generateDefaultFuelPlan({
      points: mockPoints,
      stats: mockStats,
      climbs: [],
      waypoints: mockWaypoints,
      config: { targetCarbsPerHour: 75, avgSpeedKmh: 25 }
    });

    assert.ok(plan.length >= 4, `Expected at least 4 fuel items, got ${plan.length}`);

    // Verify waypoints were extracted as aid stations
    const feedItem = plan.find(it => it.isAidStation && it.name.includes('Feed Station 1'));
    assert.ok(feedItem, 'Expected Feed Station 1 to be extracted');
    assert.strictEqual(feedItem.distM, 25000);

    const waterItem = plan.find(it => it.isAidStation && it.name.includes('Water Refill'));
    assert.ok(waterItem, 'Expected Water Refill to be extracted');
    assert.strictEqual(waterItem.distM, 45000);

    // Verify chronological order
    for (let i = 1; i < plan.length; i++) {
      assert.ok(plan[i].distM >= plan[i - 1].distM, 'Items must be in ascending distance order');
    }

    // Verify calculated fields
    plan.forEach(it => {
      assert.ok(it.id);
      assert.ok(it.name);
      assert.ok(it.icon);
      assert.ok(typeof it.carbsG === 'number');
      assert.ok(typeof it.timeSec === 'number');
      assert.ok(typeof it.timeStr === 'string');
      assert.ok(typeof it.grade === 'number');
    });
  });

  it('places caffeine / high-carb gel before categorized climbs', () => {
    const mockClimbs = [{
      id: 'c1',
      category: 'Cat 1',
      startKm: 30,
      summitKm: 38,
      lengthKm: 8.0,
      avgGrade: 8.0,
      enabled: true
    }];

    const plan = generateDefaultFuelPlan({
      points: mockPoints,
      stats: mockStats,
      climbs: mockClimbs,
      waypoints: [],
      config: { targetCarbsPerHour: 75, avgSpeedKmh: 25 }
    });

    const preClimbItem = plan.find(it => it.distM >= 26000 && it.distM <= 30000);
    assert.ok(preClimbItem, 'Expected pre-climb fueling item before 30km');
    assert.ok(preClimbItem.type === 'caff_gel' || preClimbItem.type === 'gel_high_carb');
    assert.strictEqual(preClimbItem.name, 'Caff Gel (Cat 1)');
  });

  it('generates default fueling plan using custom product defaults and excludes rice cake', () => {
    const customDefaults = {
      gelCarbs: 30,
      bottleCarbs: 55,
      bottleFluidMl: 600,
      barCarbs: 42,
      hcGelCarbs: 45,
      caffGelCarbs: 35
    };

    // Long enough for bars and bottles early on, gels later, and one gel of each kind before a climb
    const plan = generateDefaultFuelPlan({
      points: Array.from({ length: 13 }, (_, i) => ({ dist: i * 10000, smoothEle: 200 })),
      stats: { ...mockStats, totalDist: 120000 },
      climbs: [
        { id: 'c1', category: 'Cat 1', startKm: 60, summitKm: 64, enabled: true },
        { id: 'c3', category: 'Cat 3', startKm: 90, summitKm: 94, enabled: true }
      ],
      waypoints: [],
      config: {
        productDefaults: customDefaults
      }
    });

    const expected = {
      gel: [30, 0],
      bottle_mix: [55, 600],
      bar: [42, 0],
      gel_high_carb: [45, 0],
      caff_gel: [35, 0]
    };
    for (const [type, amounts] of Object.entries(expected)) {
      const ofType = plan.filter(it => it.type === type);
      assert.ok(ofType.length > 0, `Plan should contain a ${type}`);
      for (const it of ofType) assert.deepStrictEqual([it.carbsG, it.fluidMl], amounts, type);
    }

    const allPlanText = plan.map(it => `${it.name} ${it.notes || ''}`).join(' ');
    assert.ok(!allPlanText.toLowerCase().includes('rice cake'), 'Plan should have no rice cake mentions');
  });

  it('handles empty points or zero distance gracefully', () => {
    const emptyPlan = generateDefaultFuelPlan({ points: [], stats: null });
    assert.deepStrictEqual(emptyPlan, []);
  });
});

describe('Fueling Module: Hourly Carbohydrate Distribution', () => {
  it('calculates hourly distribution and total intake accurately', () => {
    const mockItems = [
      { distM: 10000, carbsG: 40, fluidMl: 500 }, // ~24 min (Hour 1)
      { distM: 20000, carbsG: 35, fluidMl: 0 },   // ~48 min (Hour 1)
      { distM: 35000, carbsG: 25, fluidMl: 0 },   // ~1h 24m (Hour 2)
      { distM: 45000, carbsG: 40, fluidMl: 500 }  // ~1h 48m (Hour 2)
    ];

    const result = calculateHourlyIntake(mockItems, 50000, 25); // 50km at 25 km/h = 2.0 hours
    assert.strictEqual(result.totalCarbsG, 140);
    assert.strictEqual(result.totalFluidMl, 1000);
    assert.strictEqual(result.hours.length, 2);
    assert.strictEqual(result.hours[0].carbsG, 75);
    assert.strictEqual(result.hours[1].carbsG, 65);
    assert.strictEqual(result.avgCarbsPerHour, 70);
  });
});

describe('Fueling Renderer Module: SVG Output', () => {
  it('generates valid vector SVG markup matching physical dimensions', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const mockState = {
      settings: {
        widthMm: 110,
        heightMm: 35,
        radiusMm: 2,
        theme: 'white',
        units: 'metric',
        showHeader: true,
        showCutGuidelines: true
      },
      stats: { totalDist: 60000 },
      fueling: {
        mode: 'km',
        targetCarbsPerHour: 75,
        avgSpeedKmh: 25,
        items: [
          { id: 'f1', distM: 15000, name: 'Carb Drink 500ml', carbsG: 40, icon: '🍾', type: 'bottle', isHazard: false },
          { id: 'f2', distM: 30000, name: 'Energy Gel', carbsG: 25, icon: '⚡', type: 'gel', isHazard: false },
          { id: 'f3', distM: 45000, name: 'Steep Climb Gel', carbsG: 30, icon: '⚡☕', type: 'caff_gel', isHazard: true, hazardType: 'climb', grade: 10.5 }
        ]
      }
    };

    const svg = renderFuelingSVG(mockState);
    assert.ok(svg.includes('id="fueling-svg-elem"'));
    assert.ok(svg.includes('width="35mm"'));
    assert.ok(svg.includes('height="115mm"'));
    assert.ok(svg.includes('viewBox="0 0 35 115"'));
    assert.ok(svg.includes('15.0k'));
    assert.ok(svg.includes('Carb Drink 500ml'));
    assert.ok(svg.includes('40g'));
    assert.ok(svg.includes('▲11%')); // Hazard tag

    // Custom dimensions override
    const customSvg = renderFuelingSVG(mockState, { widthMm: 30, heightMm: 95 });
    assert.ok(customSvg.includes('width="30mm"'));
    assert.ok(customSvg.includes('height="95mm"'));
  });

  it('renders time mode with HH:MM format tags', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const mockState = {
      settings: { widthMm: 100, heightMm: 28, theme: 'dark' },
      stats: { totalDist: 50000 },
      fueling: {
        mode: 'time',
        targetCarbsPerHour: 75,
        avgSpeedKmh: 25,
        items: [
          { id: 'f1', distM: 12500, timeSec: 1800, name: 'Maurten Gel', carbsG: 25, icon: '⚡', type: 'gel' }
        ]
      }
    };

    const svg = renderFuelingSVG(mockState);
    assert.ok(svg.includes('0:30'));
    assert.ok(svg.includes('Maurten Gel'));
  });

  it('renders pro typographic badge pills (MIX, GEL, CAF, HC) and excludes raw emojis from SVG', async () => {
    const { renderFuelingSVG, CUE_BADGES, getCueBadgeStyle } = await import('../js/fueling-renderer.js');
    assert.ok(CUE_BADGES.gel);
    assert.equal(CUE_BADGES.gel.code, 'GEL');
    assert.equal(CUE_BADGES.bottle_mix.code, 'MIX');
    assert.equal(CUE_BADGES.caff_gel.code, 'CAF');
    assert.equal(CUE_BADGES.feed_zone.code, 'AID');

    const darkStyle = getCueBadgeStyle({ type: 'caff_gel' }, true);
    assert.equal(darkStyle.code, 'CAF');

    const mockState = {
      settings: { fuelingWidthMm: 35, fuelingHeightMm: 115, theme: 'white' },
      stats: { totalDist: 60000 },
      fueling: {
        mode: 'km',
        targetCarbsPerHour: 75,
        avgSpeedKmh: 25,
        items: [
          { id: 'f1', distM: 15000, name: 'Drink Mix', carbsG: 40, icon: '🍾', type: 'bottle_mix' },
          { id: 'f2', distM: 30000, name: 'Energy Gel', carbsG: 25, icon: '⚡', type: 'gel' },
          { id: 'f3', distM: 45000, name: 'Caff Shot', carbsG: 30, icon: '☕', type: 'caff_gel' }
        ]
      }
    };

    const svg = renderFuelingSVG(mockState);
    // Verifies pro badges are rendered
    assert.ok(svg.includes('>MIX<'));
    assert.ok(svg.includes('>GEL<'));
    assert.ok(svg.includes('>CAF<'));
    // Verifies cartoon emojis are NOT rendered as sticker text
    assert.ok(!svg.includes('>🍾<'));
    assert.ok(!svg.includes('>⚡<'));
    assert.ok(!svg.includes('>☕<'));
  });

  it('enforces 4-slot collision-free layout and textLength clamping on long item names', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const mockState = {
      settings: { fuelingWidthMm: 35, fuelingHeightMm: 115, theme: 'white', title: 'A Very Long Grand Tour Queen Stage Title That Exceeds Width' },
      stats: { totalDist: 80000 },
      fueling: {
        mode: 'km',
        targetCarbsPerHour: 80,
        avgSpeedKmh: 28,
        items: [
          { id: 'f1', distM: 20000, name: 'Super Ultra Long Drink Mix Name That Could Overlap Without Clamping', carbsG: 50, type: 'bottle_mix' }
        ]
      }
    };

    const svg = renderFuelingSVG(mockState);
    // Verifies textLength constraint is applied to avoid visual collision
    assert.ok(svg.includes('textLength='));
    assert.ok(svg.includes('lengthAdjust="spacingAndGlyphs"'));
    assert.ok(svg.includes('50g'));
    // Verifies header title is safely handled
    assert.ok(svg.includes('class="fueling-header"'));
  });

  it('does not stretch short item names with textLength or lengthAdjust', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const mockState = {
      settings: { fuelingWidthMm: 35, fuelingHeightMm: 115, theme: 'white', title: 'Route Fueling' },
      stats: { totalDist: 80000 },
      fueling: {
        mode: 'km',
        targetCarbsPerHour: 80,
        avgSpeedKmh: 28,
        items: [
          { id: 'f1', distM: 20000, name: 'Bar', carbsG: 40, type: 'bar' },
          { id: 'f2', distM: 40000, name: 'Gel', carbsG: 25, type: 'gel' },
          { id: 'f3', distM: 60000, name: 'Carb Mix', carbsG: 50, type: 'bottle_mix' }
        ]
      }
    };

    const svg = renderFuelingSVG(mockState);
    // Verifies short names are not distorted or horizontally stretched with textLength
    assert.ok(!svg.includes('textLength='));
    assert.ok(!svg.includes('lengthAdjust='));
    assert.ok(svg.includes('>Bar</text>'));
    assert.ok(svg.includes('>Gel</text>'));
    assert.ok(svg.includes('>Carb Mix</text>'));
  });
});

describe('Fueling Store: Product Defaults Management', () => {
  it('updates product defaults without modifying existing items when applyToExisting is false', async () => {
    const { createStore } = await import('../js/store.js');
    const store = createStore();
    const item = store.addFuelItem({ type: 'gel', name: 'Standard Gel', carbsG: 25 });

    store.updateProductDefaults({ gelCarbs: 30, bottleCarbs: 50 }, false);
    const state = store.getFuelingState();
    assert.strictEqual(state.productDefaults.gelCarbs, 30);
    assert.strictEqual(state.productDefaults.bottleCarbs, 50);

    // Existing item should remain at 25g
    const existing = state.items.find(it => it.id === item.id);
    assert.strictEqual(existing.carbsG, 25);
  });

  it('updates product defaults and updates existing items when applyToExisting is true', async () => {
    const { createStore } = await import('../js/store.js');
    const store = createStore();
    const gel = store.addFuelItem({ type: 'gel', carbsG: 25 });
    const bottle = store.addFuelItem({ type: 'bottle_mix', carbsG: 40, fluidMl: 500 });
    const bar = store.addFuelItem({ type: 'bar', carbsG: 35 });

    store.updateProductDefaults({
      gelCarbs: 32,
      bottleCarbs: 60,
      bottleFluidMl: 650,
      barCarbs: 45
    }, true);

    const state = store.getFuelingState();
    const updatedGel = state.items.find(it => it.id === gel.id);
    const updatedBottle = state.items.find(it => it.id === bottle.id);
    const updatedBar = state.items.find(it => it.id === bar.id);

    assert.strictEqual(updatedGel.carbsG, 32);
    assert.strictEqual(updatedBottle.carbsG, 60);
    assert.strictEqual(updatedBottle.fluidMl, 650);
    assert.strictEqual(updatedBar.carbsG, 45);
  });

  it('uses configured product defaults when adding new items without explicit carbs', async () => {
    const { createStore } = await import('../js/store.js');
    const store = createStore();
    store.updateProductDefaults({ gelCarbs: 30, barCarbs: 40 });

    const newGel = store.addFuelItem({ type: 'gel' });
    assert.strictEqual(newGel.carbsG, 30);

    const newBar = store.addFuelItem({ type: 'bar' });
    assert.strictEqual(newBar.carbsG, 40);
  });
});

describe('Fueling Panel UI: Card Rendering & Editable Fields', () => {
  it('renders fuel item cards with editable inputs, non-draggable inputs, and drag handle', async () => {
    const { createStore } = await import('../js/store.js');
    const { renderFuelingPanel } = await import('../js/ui/fueling-panel.js');

    const store = createStore();
    store.setActiveView('fueling');
    store.addFuelItem({
      distM: 10000,
      name: 'Gel',
      type: 'gel',
      icon: '⚡',
      carbsG: 25
    });

    const mockListEl = {
      innerHTML: '',
      querySelectorAll() { return []; },
      querySelector() { return null; },
      contains() { return false; }
    };

    const origDoc = globalThis.document;
    globalThis.document = {
      activeElement: null,
      getElementById: (id) => {
        if (id === 'fuel-list') return mockListEl;
        return { textContent: '', value: '', style: {}, innerHTML: '' };
      },
      querySelectorAll: () => []
    };

    try {
      renderFuelingPanel(store);
      assert.ok(mockListEl.innerHTML.includes('class="fuel-card-meta-row"'));
      assert.ok(mockListEl.innerHTML.includes('class="fuel-type-select'));
      assert.ok(mockListEl.innerHTML.includes('class="fuel-card-name-row"'));
      assert.ok(mockListEl.innerHTML.includes('class="fuel-name-input"'));
      assert.ok(mockListEl.innerHTML.includes('data-action="edit-name"'));
      assert.ok(mockListEl.innerHTML.includes('value="Gel"'));
      assert.ok(mockListEl.innerHTML.includes('draggable="false"'));
      assert.ok(mockListEl.innerHTML.includes('class="fuel-card-handle" draggable="true"'));
      // Ensure the outer card does not have draggable="true"
      assert.ok(!mockListEl.innerHTML.includes('<div class="fuel-item-card" data-id= draggable="true"'));
    } finally {
      globalThis.document = origDoc;
    }
  });

  it('updates fuel item name when modified and reflects in SVG output', async () => {
    const { createStore } = await import('../js/store.js');
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');

    const store = createStore();
    const item = store.addFuelItem({
      distM: 12000,
      name: 'Gel',
      type: 'gel',
      icon: '⚡',
      carbsG: 25
    });

    // Verify initial SVG includes 'Gel'
    let svg = renderFuelingSVG(store.getState());
    assert.ok(svg.includes('>Gel<'));

    // Update item name
    store.updateFuelItem(item.id, { name: 'Maurten Gel 100' });
    const updated = store.getFuelingState().items.find(it => it.id === item.id);
    assert.strictEqual(updated.name, 'Maurten Gel 100');

    // Verify updated SVG reflects new name
    svg = renderFuelingSVG(store.getState());
    assert.ok(svg.includes('>Maurten Gel 100<'));
  });
});

describe('Fueling Module: Ultra-Distance & Loop Course Robustness', () => {
  it('generates a realistic, GI-safe plan on 300km loop course', async () => {
    const { parseGPX } = await import('../js/parser.js');
    const { processTrackSignal, matchWaypointsToTrack } = await import('../js/signal.js');

    // Synthetic 305 km circle with a 3 km Cat 4 climb every 40 km, starting and finishing on the same spot
    const centerLat = 45, centerLon = 7, radiusKm = 48.5, n = 3050;
    const kmPerDegLon = 111.2 * Math.cos(centerLat * Math.PI / 180);
    const onCircle = (i) => {
      const angle = (i % n) / n * 2 * Math.PI;
      return {
        lat: (centerLat + radiusKm * Math.sin(angle) / 111.2).toFixed(6),
        lon: (centerLon + radiusKm * Math.cos(angle) / kmPerDegLon).toFixed(6)
      };
    };
    const elevation = (km) => {
      const intoClimb = (km + 20) % 40;
      if (intoClimb < 3) return 400 + intoClimb * 33;
      if (intoClimb < 6) return 499 - (intoClimb - 3) * 33;
      return 400;
    };
    const trkpts = Array.from({ length: n + 1 }, (_, i) => {
      const { lat, lon } = onCircle(i);
      return `<trkpt lat="${lat}" lon="${lon}"><ele>${elevation(i / 10).toFixed(1)}</ele></trkpt>`;
    }).join('');
    const finish = onCircle(0);
    const xml = `<?xml version="1.0"?><gpx version="1.1"><wpt lat="${finish.lat}" lon="${finish.lon}"><name>Finish</name></wpt><trk><trkseg>${trkpts}</trkseg></trk></gpx>`;

    const parsed = parseGPX(xml);
    const { points, stats, climbs } = processTrackSignal(parsed.coords);
    const waypoints = matchWaypointsToTrack(parsed.rawWaypoints, parsed.coords, points);

    // Verify finish matched to the end of the loop, not the start
    const finishWpt = waypoints.find(w => w.label.includes('Finish'));
    assert.ok(finishWpt, 'Finish waypoint should exist');
    assert.ok(finishWpt.distM > 300000, `Expected finish distance > 300km, got ${finishWpt.distM}`);

    const plan = generateDefaultFuelPlan({
      points,
      stats,
      climbs,
      waypoints,
      config: { targetCarbsPerHour: 75, avgSpeedKmh: 25 }
    });

    assert.ok(plan.length >= 15 && plan.length <= 32, `Plan length should be balanced (15-32 items), got ${plan.length}`);

    // Verify no 0km feed zone
    const startFeed = plan.find(it => it.distM === 0 && it.carbsG > 0);
    assert.strictEqual(startFeed, undefined, 'Should not schedule 40g feed zone at km 0.00');

    // Verify Cat 4 climbs get pre-climb fueling
    const cat4PreClimb = plan.find(it => it.name.includes('(Cat 4)'));
    assert.ok(cat4PreClimb, 'Should generate pre-climb fueling for Cat 4 climbs');

    // Verify hourly intake and average rate
    const intake = calculateHourlyIntake(plan, stats.totalDist, 25);
    assert.ok(intake.avgCarbsPerHour >= 60 && intake.avgCarbsPerHour <= 80, `Average carbs/h should be in 60-80g range, got ${intake.avgCarbsPerHour}`);
    assert.ok(intake.totalFluidMl <= 5500, `Total fluid should be realistic (<= 5500ml), got ${intake.totalFluidMl}ml`);

    // Verify max hourly carbs does not exceed 100g (no 130g gut-rot spikes)
    intake.hours.forEach(h => {
      assert.ok(h.carbsG <= 100, `Hour ${h.hour} carbs (${h.carbsG}g) should not exceed 100g`);
    });
  });

  it('guarantees zero decal height overflow in renderFuelingSVG with high item count', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const mockItems = [];
    for (let i = 0; i < 35; i++) {
      mockItems.push({
        id: `it-${i}`,
        distM: (i + 1) * 8000,
        timeSec: (i + 1) * 1200,
        name: i % 2 === 0 ? 'Energy Gel' : 'Solid Bar',
        type: i % 2 === 0 ? 'gel' : 'bar',
        carbsG: 25,
        fluidMl: 0,
        isHazard: false
      });
    }

    const mockState = {
      settings: { fuelingWidthMm: 35, fuelingHeightMm: 115, theme: 'white' },
      stats: { totalDist: 300000 },
      fueling: { mode: 'km', targetCarbsPerHour: 75, avgSpeedKmh: 25, items: mockItems }
    };

    const svg = renderFuelingSVG(mockState);
    const rowYPositions = [...svg.matchAll(/transform="translate\([^,]+,\s*([^)]+)\)"/g)].map(m => parseFloat(m[1]));
    const maxRowY = Math.max(...rowYPositions);

    // Decal height is 115mm, footer is at 108.4mm; last row must be <= 106mm
    assert.ok(maxRowY <= 106, `Max row Y (${maxRowY}mm) must not exceed 106mm on 115mm decal`);
  });

  it('never drops a cue without saying so: drawn rows + "+N in studio" = all cues', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const sizes = [[35, 115], [35, 90], [35, 150], [40, 100], [60, 140], [70, 115]];
    for (const [fuelingWidthMm, fuelingHeightMm] of sizes) {
      const minRowsPerCol = Math.floor((fuelingHeightMm - 20.5) / 2.8); // 13.1 header, 6.6 footer, 0.5 gap, 0.3 spare
      for (let n = 1; n <= 90; n++) {
        const items = Array.from({ length: n }, (_, i) => ({ id: `it-${i}`, distM: (i + 1) * 3000, name: 'Gel', type: 'gel', carbsG: 25 }));
        const svg = renderFuelingSVG({
          settings: { fuelingWidthMm, fuelingHeightMm, theme: 'white' },
          stats: { totalDist: 300000 },
          fueling: { mode: 'km', items }
        });
        const drawn = svg.match(/class="fuel-item-row"/g).length;
        const noticed = Number(svg.match(/\+(\d+) in studio/)?.[1] ?? 0);
        const at = `${n} cues on ${fuelingWidthMm}x${fuelingHeightMm} mm`;
        assert.equal(drawn + noticed, n, `${at}: ${drawn} drawn, ${noticed} noticed`);
        if (n <= minRowsPerCol) assert.equal(drawn, n, `${at}: all of them fit`);
      }
    }
  });

  it('titles the distance column with the unit it shows', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const items = Array.from({ length: 8 }, (_, i) => ({ id: `it-${i}`, distM: (i + 1) * 16093.44, timeSec: 3600, name: 'Gel', type: 'gel', carbsG: 25 }));
    const titlesOf = (units, mode, fuelingWidthMm) => {
      const svg = renderFuelingSVG({
        settings: { units, fuelingWidthMm, fuelingHeightMm: 115 },
        stats: { totalDist: 160000 },
        fueling: { mode, items }
      });
      return [...svg.matchAll(/>(KM|MI|TIME)<\/text>/g)].map(m => m[1]);
    };
    assert.deepEqual(titlesOf('metric', 'km', 35), ['KM']);
    assert.deepEqual(titlesOf('imperial', 'km', 35), ['MI']);
    assert.deepEqual(titlesOf('imperial', 'km', 70), ['MI', 'MI']);
    assert.deepEqual(titlesOf('imperial', 'time', 35), ['TIME']);
  });

  it('renders multi-column 2-column layout when decal width >= 55mm', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    const mockItems = [];
    for (let i = 0; i < 16; i++) {
      mockItems.push({
        id: `col-it-${i}`,
        distM: (i + 1) * 10000,
        timeSec: (i + 1) * 1500,
        name: 'Item ' + (i + 1),
        type: 'gel',
        carbsG: 25,
        fluidMl: 0,
        isHazard: false
      });
    }

    const mockState = {
      settings: { fuelingWidthMm: 70, fuelingHeightMm: 115, theme: 'white' },
      stats: { totalDist: 160000 },
      fueling: { mode: 'km', targetCarbsPerHour: 75, avgSpeedKmh: 25, items: mockItems }
    };

    const svg = renderFuelingSVG(mockState, { widthMm: 70 });
    const colXPositions = new Set([...svg.matchAll(/transform="translate\(([^,]+),/g)].map(m => parseFloat(m[1])));
    assert.ok(colXPositions.size >= 2, 'Should position items in at least 2 distinct column X offsets');
  });

  it('calculates elapsed seconds including aid station stoppage time', () => {
    // 25km at 25km/h = 3600s + 600s stop = 4200s
    const sec = distToElapsedSeconds(25000, 25, 600);
    assert.strictEqual(sec, 4200);
  });
});





describe('Fueling: product defaults and item edits', () => {
  const route = Array.from({ length: 600 }, (_, i) => ({ lat: 45 + i * 0.0005, lon: 6, ele: 300 + 200 * Math.sin(i / 80) }));

  it('defaultAmountsFor covers every item type from one table', () => {
    const defs = { gelCarbs: 22, hcGelCarbs: 45, caffGelCarbs: 28, barCarbs: 38, bottleCarbs: 60, bottleFluidMl: 750 };
    assert.deepEqual(defaultAmountsFor('gel', defs), { carbsG: 22, fluidMl: 0 });
    assert.deepEqual(defaultAmountsFor('hc', defs), { carbsG: 45, fluidMl: 0 });
    assert.deepEqual(defaultAmountsFor('bottle_super', defs), { carbsG: 108, fluidMl: 1125 });
    assert.deepEqual(defaultAmountsFor('feed_zone', defs), { carbsG: 60, fluidMl: 750 });
    assert.deepEqual(defaultAmountsFor('water', defs), { carbsG: 0, fluidMl: 750 });
    assert.deepEqual(defaultAmountsFor('salt', defs), { carbsG: 0, fluidMl: 0 }, 'preset, not a gel default');
    assert.deepEqual(defaultAmountsFor('chews', defs), { carbsG: 30, fluidMl: 0 });
  });

  it('applying new product defaults updates every bottle and gel type but leaves chews alone', () => {
    const s = createStore();
    s.setTrack({ title: 'd', coords: route });
    for (const type of ['bottle_super', 'water', 'feed_zone', 'chews']) s.addFuelItem({ distM: 1000, type, name: type, carbsG: 1, fluidMl: 1 });
    s.updateProductDefaults({ bottleCarbs: 50, bottleFluidMl: 600 }, true);
    const by = t => s.getState().fueling.items.find(it => it.name === t);
    assert.deepEqual([by('bottle_super').carbsG, by('bottle_super').fluidMl], [90, 900]);
    assert.deepEqual([by('water').carbsG, by('water').fluidMl], [0, 600]);
    assert.deepEqual([by('feed_zone').carbsG, by('feed_zone').fluidMl], [50, 600]);
    assert.deepEqual([by('chews').carbsG, by('chews').fluidMl], [1, 1]);
  });

  it('updateFuelItem keeps only editable fields, clamped', () => {
    const s = createStore();
    s.setTrack({ title: 'd', coords: route });
    const item = s.addFuelItem({ distM: 2000, type: 'gel', name: 'x', notes: 'n'.repeat(500) });
    assert.equal(item.notes.length, 200, 'notes are clamped on add');
    s.updateFuelItem(item.id, { carbsG: -5, fluidMl: 1e9, notes: 'y'.repeat(999), type: 'plutonium', id: 'hijack', timeSec: -1, enabled: 'no' });
    const it = s.getState().fueling.items.find(i => i.id === item.id);
    assert.ok(it, 'id cannot be overwritten');
    assert.equal(it.carbsG, 0);
    assert.equal(it.fluidMl, 3000);
    assert.equal(it.notes.length, 200);
    assert.equal(it.type, 'gel');
    assert.ok(it.timeSec >= 0);
    assert.equal(it.enabled, true);
    const before = s.canUndo();
    s.updateFuelItem(item.id, { bogus: 1 });
    assert.equal(s.canUndo(), before, 'an empty edit records nothing');
  });
});

describe('Fueling: the plan matches what it promises', () => {
  /** Route with climbs [startKm, lengthKm, grade%], each followed by the same descent. */
  const loadRoute = (km, climbs = []) => {
    const gradeAt = d => {
      for (const [start, len, grade] of climbs) {
        if (d >= start && d < start + len) return grade;
        if (d >= start + len && d < start + 2 * len) return -grade;
      }
      return 0;
    };
    let ele = 300;
    const coords = [];
    for (let i = 0; i <= km * 20; i++) {
      coords.push({ lat: 40 + (i * 50) / 111195, lon: 10, ele });
      ele += gradeAt(i / 20) * 0.5;
    }
    const s = createStore();
    s.setTrack({ title: 'Plan', coords });
    return s;
  };
  // All longer than two hours at 25 km/h
  const routes = {
    'flat 60 km': [60],
    'flat 150 km': [150],
    'one long climb': [100, [[40, 15, 7]]],
    'three climbs': [140, [[20, 8, 6], [55, 12, 7], [100, 10, 7]]],
    'eight short climbs': [120, [10, 23, 36, 49, 62, 75, 88, 101].map(start => [start, 3, 6])],
    'five HC climbs': [180, [[10, 12, 7], [40, 14, 7], [75, 12, 8], [110, 13, 7], [145, 15, 7]]],
    '600 km': [600, Array.from({ length: 14 }, (_, i) => [20 + i * 40, 6, 6])]
  };

  for (const [name, [km, climbs]] of Object.entries(routes)) {
    it(`meets the carb target and plans drinks: ${name}`, () => {
      const s = loadRoute(km, climbs);
      for (const target of [40, 60, 75, 90, 120]) {
        s.updateFuelSettings({ targetCarbsPerHour: target });
        s.regenerateFuelPlan();
        const { items } = s.getState().fueling;
        const hours = km / 25;
        const rate = items.reduce((sum, it) => sum + it.carbsG, 0) / hours;
        assert.ok(Math.abs(rate - target) <= target * 0.15, `target ${target} g/h: the plan gives ${rate.toFixed(0)} g/h`);

        const drinks = [0, ...items.filter(it => it.fluidMl > 0).map(it => it.timeSec), hours * 3600];
        const longestDry = Math.max(...drinks.slice(1).map((t, i) => t - drinks[i])) / 60;
        assert.ok(longestDry <= 120, `target ${target} g/h: ${longestDry.toFixed(0)} min without a drink`);

        assert.ok(items.every((it, i) => i === 0 || it.distM >= items[i - 1].distM), 'in route order');
      }
    });
  }

  it('still fuels the big climbs first', () => {
    const s = loadRoute(...routes['three climbs']);
    const names = s.getState().fueling.items.map(it => it.name);
    const big = s.getState().climbs.filter(c => c.category === 'HC' || c.category === 'Cat 1');
    assert.ok(big.length > 0);
    for (const c of big) assert.ok(names.includes(`Caff Gel (${c.category})`), `${c.category} in ${names.join(', ')}`);
  });

  it('prints the carbs per hour the plan delivers, not the target', async () => {
    const { renderFuelingSVG } = await import('../js/fueling-renderer.js');
    // 120 g over 50 km at a constant 25 km/h = 2 h -> 60 g/h
    const svg = renderFuelingSVG({
      settings: { fuelingWidthMm: 35, fuelingHeightMm: 115 },
      stats: { totalDist: 50000 },
      fueling: {
        targetCarbsPerHour: 75,
        avgSpeedKmh: 25,
        pacingMode: 'constant',
        items: [10000, 20000, 30000].map((distM, i) => ({ id: `i${i}`, distM, name: 'Mix', type: 'bottle_mix', carbsG: 40 }))
      },
      points: [{ dist: 0, smoothEle: 0, grade: 0 }, { dist: 50000, smoothEle: 0, grade: 0 }]
    });
    assert.ok(svg.includes('120g CHO · ~60g/h'), svg.match(/[^>]*g\/h/)?.[0]);
  });

  it('quick-add buttons add what they show: the rider\'s own amounts and the right type', async () => {
    const { installStubDocument } = await import('./helpers/stub-document.js');
    const { initFuelingPanel } = await import('../js/ui/fueling-panel.js');
    const dom = installStubDocument();
    try {
      const buttons = Object.fromEntries(['gel', 'gel_high_carb', 'caff_gel', 'bottle_mix', 'bar', 'water'].map(preset => {
        const btn = document.createElement('button');
        btn.dataset.fuelPreset = preset;
        return [preset, btn];
      }));
      document.querySelectorAll = sel => (sel === '[data-fuel-preset]' ? Object.values(buttons) : []);
      const s = loadRoute(60);
      s.updateProductDefaults({ gelCarbs: 45, hcGelCarbs: 60, caffGelCarbs: 33, bottleCarbs: 80, bottleFluidMl: 750, barCarbs: 50 });
      initFuelingPanel(s);

      const expected = { gel: [45, 0], gel_high_carb: [60, 0], caff_gel: [33, 0], bottle_mix: [80, 750], bar: [50, 0], water: [0, 750] };
      for (const [preset, amounts] of Object.entries(expected)) {
        const before = new Set(s.getState().fueling.items.map(it => it.id));
        buttons[preset].listeners.click[0]();
        const [added] = s.getState().fueling.items.filter(it => !before.has(it.id));
        assert.equal(added.type, preset);
        assert.deepEqual([added.carbsG, added.fluidMl], amounts, preset);
      }
    } finally {
      dom.restore();
    }
  });
});

describe('Fueling: edits are never lost', () => {
  const route = Array.from({ length: 1201 }, (_, i) => ({ lat: 45 + (i * 50) / 111195, lon: 6, ele: 200 })); // 60 km, flat
  const load = () => {
    const s = createStore();
    s.setTrack({ title: 'Edits', coords: route });
    return s;
  };
  const km = s => s.getState().fueling.items.map(it => it.distM / 1000);
  /** Runs fn with a working localStorage. */
  const withStorage = async fn => {
    const prev = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const data = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: k => data.get(k) ?? null,
        setItem: (k, v) => data.set(k, String(v)),
        removeItem: k => data.delete(k),
        key: i => [...data.keys()][i] ?? null,
        get length() { return data.size; }
      }
    });
    try {
      await fn();
    } finally {
      if (prev) Object.defineProperty(globalThis, 'localStorage', prev); else delete globalThis.localStorage;
    }
  };
  /** Replaces the plan with gels at these kilometres; returns their names in order. */
  const setGels = (s, kms) => {
    for (const it of [...s.getState().fueling.items]) s.removeFuelItem(it.id);
    kms.forEach((d, i) => s.addFuelItem({ distM: d * 1000, type: 'gel', name: `G${i + 1}` }));
  };
  const names = s => s.getState().fueling.items.map(it => it.name).join(' ');

  it('a dragged cue moves on the route, and keeps its place after a reload', () => withStorage(() => {
    const s = load();
    setGels(s, [10, 20, 30, 40]);
    const moved = s.reorderFuelItems(0, 2); // first cue dropped between 30 and 40 km
    assert.equal(names(s), 'G2 G3 G1 G4');
    assert.deepEqual(km(s), [20, 30, 35, 40]);
    assert.equal(moved.timeSec, (35 / 25) * 3600, 'its time follows');

    s.reorderFuelItems(3, 0); // to the start: halfway between 0 and 20 km
    assert.deepEqual(km(s), [10, 20, 30, 35]);
    s.reorderFuelItems(0, 3); // to the end: halfway between 35 km and the finish at 60 km
    assert.ok(Math.abs(km(s)[3] - 47.5) < 0.01, `${km(s)}`);
    assert.equal(names(s), 'G2 G3 G1 G4');

    const reloaded = load();
    assert.equal(names(reloaded), names(s));
    assert.deepEqual(km(reloaded), km(s));

    s.undo();
    assert.deepEqual(km(s), [10, 20, 30, 35]);
  }));

  it('a cue moved past the finish stays at the finish, also after a reload', () => withStorage(() => {
    const s = load();
    setGels(s, [10, 20]);
    const last = s.getState().fueling.items[1];
    s.updateFuelItem(last.id, { distM: 500000 });
    const added = s.addFuelItem({ distM: 90000, type: 'gel', name: 'G3' });
    for (const it of [last, added]) assert.ok(Math.abs(it.distM - 60000) <= 10, `${it.distM} m`);
    const reloaded = load();
    assert.equal(names(reloaded), 'G1 G2 G3');
  }));

  it('a cleared plan stays cleared after a reload and in a link', () => withStorage(async () => {
    const { serializeBinaryState, deserializeBinaryState } = await import('../js/share.js');
    const s = load();
    assert.ok(s.getState().fueling.items.length > 0);
    setGels(s, []);
    assert.deepEqual(load().getState().fueling.items, []);

    const receiver = createStore();
    receiver.loadPayload(deserializeBinaryState(serializeBinaryState(s.getState())));
    assert.deepEqual(receiver.getState().fueling.items, []);

    s.regenerateFuelPlan();
    assert.ok(load().getState().fueling.items.length > 0, 'Auto brings a plan back');
  }));

  it('a broken saved plan is still replaced by a fresh one', () => withStorage(() => {
    load();
    const key = [...Array(localStorage.length).keys()].map(i => localStorage.key(i)).find(k => k.includes('_route_'));
    localStorage.setItem(key, JSON.stringify({ customized: true, items: [{ distM: 'x' }, null] }));
    assert.ok(load().getState().fueling.items.length > 0);
  }));

  describe('cue cards', () => {
    /** The fuel panel on a stub DOM, with helpers that fire events the way a browser does. */
    const openPanel = async s => {
      const { installStubDocument } = await import('./helpers/stub-document.js');
      const { initFuelingPanel, renderFuelingPanel } = await import('../js/ui/fueling-panel.js');
      const dom = installStubDocument();
      initFuelingPanel(s);
      s.subscribe(() => renderFuelingPanel(s));
      renderFuelingPanel(s);
      const list = document.getElementById('fuel-list');
      const fire = (type, target) => (list.listeners[type] || []).forEach(fn => fn({ target, key: '', preventDefault() {}, stopPropagation() {} }));
      const control = (tag, action, id, value, shown = value) => {
        const el = {
          dataset: { action, id },
          value,
          defaultValue: shown,
          matches: sel => sel.split(',').some(part => part.trim().startsWith(tag)),
          closest: sel => (el.matches(sel) ? el : null)
        };
        return el;
      };
      return { dom, list, fire, control, settle: () => new Promise(resolve => setTimeout(resolve, 5)) };
    };

    it('a click on delete right after editing another field works', async () => {
      const s = load();
      setGels(s, [10, 20, 30]);
      const [first, second] = s.getState().fueling.items;
      const { dom, list, fire, control, settle } = await openPanel(s);
      try {
        const cards = list.innerHTML;
        const deleteBtn = control('button', 'delete', second.id);
        // Browser order: press on delete, the edited field commits, release, click
        fire('pointerdown', deleteBtn);
        const grams = control('input', 'edit-carbs', first.id, '55', '25');
        fire('change', grams);
        fire('focusout', grams);
        await settle();
        assert.equal(s.getState().fueling.items[0].carbsG, 55, 'the edit is saved at once');
        assert.equal(list.innerHTML, cards, 'the pressed button must still exist');
        dom.dispatchWindow('pointerup', {});
        fire('click', deleteBtn);
        await settle();
        assert.equal(names(s), 'G1 G3');
        assert.ok(!list.innerHTML.includes(second.id), 'cards are up to date afterwards');
        assert.ok(list.innerHTML.includes('value="55"'));
      } finally {
        dom.restore();
      }
    });

    it('cards re-render only after focus has moved on, so Tab keeps working', async () => {
      const s = load();
      setGels(s, [10, 20]);
      const { dom, list, fire, control, settle } = await openPanel(s);
      try {
        const cards = list.innerHTML;
        fire('change', control('input', 'edit-carbs', s.getState().fueling.items[0].id, '55', '25'));
        assert.equal(list.innerHTML, cards, 'unchanged while the field loses focus');
        await settle();
        assert.ok(list.innerHTML.includes('value="55"'));
      } finally {
        dom.restore();
      }
    });

    it('leaving a distance field untouched does not round the cue', async () => {
      const s = load();
      setGels(s, [11.823]);
      const { dom, fire, control } = await openPanel(s);
      try {
        fire('focusout', control('input', 'edit-dist', s.getState().fueling.items[0].id, '11.8'));
        assert.equal(s.getState().fueling.items[0].distM, 11823);
      } finally {
        dom.restore();
      }
    });
  });
});
