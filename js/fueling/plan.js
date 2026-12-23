/**
 * Automatic fuel plan generation and hourly carbohydrate intake distribution.
 *
 * @module fueling/plan
 */

import { DEFAULT_FUELING_CONFIG, DEFAULT_FUEL_PRODUCT_DEFAULTS, FUEL_PRESETS, generateFuelId } from './presets.js';
import { detectTerrainHazard, findNearestSafeWindow } from './terrain.js';
import { distToElapsedSeconds, formatElapsedSeconds } from './timing.js';
import { buildPacing } from './pacing.js';

/** Upper bound on cadence feeds, so a corrupted track can't grow the plan without end (a 24 h race needs ~70). */
const MAX_CADENCE_FEEDS = 1000;
/** No cadence feed before this much riding, and none in the last kilometres. */
const FIRST_FEED_SEC = 20 * 60;
const NO_FEED_BEFORE_FINISH_M = 3500;
/** Shortest time between two feeds, and the share of a feed's own duration that must pass before the next one. */
const MIN_FEED_GAP_SEC = 10 * 60;
const FEED_GAP_SHARE = 0.6;
/** Drinks are planned about this far apart (roughly 400-450 ml/h with 500 ml bottles). */
const DRINK_EVERY_SEC = 65 * 60;
/** A stretch without any drink longer than this gets plain water, which costs no carbs. */
const MAX_DRY_SEC = 100 * 60;
/** Gels that would last less than this are replaced by high-carb gels. */
const MIN_GEL_DURATION_SEC = 15 * 60;
/** How far ahead of the carb target a climb gel may put the rider: big climbs, all others. */
const MAX_LEAD_BIG_CLIMB_SEC = 30 * 60;
const MAX_LEAD_SEC = 15 * 60;

/**
 * Automatically generates a recommended "Pro Default" fueling strategy:
 * - Meets the target carbs/h (default 75g CHO/h) over the whole ride: every feed covers the
 *   time its carbs last, so a climb gel or aid station moves the feeds around it
 * - Plans a drink about every hour; when one is due, it replaces a cadence or climb gel
 * - Ingests GPX waypoints (`feed`, `water`, `food`) as fixed Aid Station stops
 * - Places solid foods in the first third of the race on flat terrain
 * - Times caffeine/high-carb gels 10-15 mins (1.5-3km) before categorized climbs, as long as
 *   they don't push intake well past the target
 * - Avoids steep climbs (>8.5%) and descents (<-5%) except on long sustained climbs (>5km)
 * - Spaces cadence feeds by elapsed time from the pacing model, so feeds land closer
 *   together (in km) on slow climbs and further apart on fast flats
 *
 * @param {Object} params
 * @param {Array<Object>} params.points - Route points
 * @param {Object} params.stats - Route statistics
 * @param {Array<Object>} [params.climbs=[]] - Detected climbs
 * @param {Array<Object>} [params.waypoints=[]] - Route waypoints
 * @param {Object} [params.config=DEFAULT_FUELING_CONFIG] - Configuration overrides
 * @returns {Array<Object>} Generated list of fuel items
 */
export function generateDefaultFuelPlan({ points, stats, climbs = [], waypoints = [], config = {} }) {
  if (!points || points.length < 2 || !stats || stats.totalDist <= 0) {
    return [];
  }

  const cfg = { ...DEFAULT_FUELING_CONFIG, ...config };
  const prod = { ...DEFAULT_FUEL_PRODUCT_DEFAULTS, ...(cfg.productDefaults || {}) };
  const targetCarbsPerHour = Math.max(30, Math.min(130, cfg.targetCarbsPerHour || 75));
  const avgSpeedKmh = Math.max(10, Math.min(60, cfg.avgSpeedKmh || 25));
  const totalDistM = stats.totalDist;
  const pacing = buildPacing(points, { ...cfg, avgSpeedKmh });
  const tAt = distM => pacing.timeAt(distM);

  const items = [];

  // 1. Ingest existing waypoints as Aid Stations / Water stops
  const mappedWaypoints = (waypoints || []).filter(w => w && w.enabled !== false && w.distM >= 0 && w.distM <= totalDistM);
  for (const wpt of mappedWaypoints) {
    const wptType = wpt.type || 'feed';
    const isFinish = wpt.distM >= totalDistM - 1000;
    const isStart = wpt.distM < 1000;
    const cleanLabel = (wpt.label || (wptType === 'water' ? 'Water' : (wptType === 'food' ? 'Bar' : 'Feed Zone'))).trim();

    if (wptType === 'feed') {
      items.push({
        id: generateFuelId(),
        distM: Math.round(wpt.distM),
        name: isFinish ? `${cleanLabel} (Finish)` : cleanLabel,
        type: 'feed_zone',
        icon: FUEL_PRESETS.feed_zone.icon,
        carbsG: isFinish || isStart ? 0 : (prod.bottleCarbs || 40),
        fluidMl: isFinish || isStart ? 0 : (prod.bottleFluidMl || 500),
        isAidStation: true,
        notes: isFinish ? 'Finish line recovery & resupply' : (isStart ? 'Start staging & bottle check' : 'Refill bottles & grab supplies')
      });
    } else if (wptType === 'water') {
      items.push({
        id: generateFuelId(),
        distM: Math.round(wpt.distM),
        name: isFinish ? `${cleanLabel} (Finish)` : cleanLabel,
        type: 'water',
        icon: FUEL_PRESETS.water.icon,
        carbsG: 0,
        fluidMl: isFinish || isStart ? 0 : (prod.bottleFluidMl || 500),
        isAidStation: true,
        notes: isFinish ? 'Finish hydration' : 'Top off hydration'
      });
    } else if (wptType === 'food') {
      items.push({
        id: generateFuelId(),
        distM: Math.round(wpt.distM),
        name: cleanLabel,
        type: 'bar',
        icon: FUEL_PRESETS.bar.icon,
        carbsG: isFinish || isStart ? 0 : (prod.barCarbs || 35),
        fluidMl: 0,
        isAidStation: true,
        notes: 'Solid fuel checkpoint'
      });
    }
  }

  // 2. Climb Pre-Fueling & Long Climb Mid-Feeds (used in step 3 where the carb target allows)
  const climbFeeds = [];
  const majorClimbs = (climbs || []).filter(c => {
    if (!c || c.enabled === false) return false;
    const cat = String(c.category || '');
    return cat === 'HC' || cat.includes('1') || cat.includes('2') || cat.includes('3') || cat.includes('4');
  });
  for (const climb of majorClimbs) {
    const cStartM = (climb.startKm || 0) * 1000;
    const cSummitM = (climb.summitKm || 0) * 1000;
    const cLengthM = cSummitM - cStartM;

    // Place pre-climb caffeine/gel 2km before climb start (in safe approach)
    if (cStartM > 4000) {
      const preClimbM = Math.max(1000, cStartM - 2000);
      const safePreClimbM = findNearestSafeWindow(points, preClimbM, 1500, 'backward');

      // Check if another item is already close (< 3.5km)
      const hasCloseItem = [...items, ...climbFeeds].some(it => Math.abs(it.distM - safePreClimbM) < 3500);
      if (!hasCloseItem) {
        const catStr = String(climb.category || '');
        const isBigClimb = catStr.toUpperCase().includes('HC') || catStr.includes('1');
        const isMidClimb = catStr.includes('2') || catStr.includes('3');
        const type = isBigClimb ? 'caff_gel' : (isMidClimb ? 'gel_high_carb' : 'gel');
        const name = isBigClimb ? `Caff Gel (${climb.category})` : (isMidClimb ? `HC Gel (${climb.category})` : `Gel (${climb.category})`);
        const carbs = isBigClimb ? (prod.caffGelCarbs || 30) : (isMidClimb ? (prod.hcGelCarbs || 40) : (prod.gelCarbs || 25));
        climbFeeds.push({
          id: generateFuelId(),
          distM: Math.round(safePreClimbM),
          name,
          type,
          icon: FUEL_PRESETS[type]?.icon || '⚡',
          carbsG: carbs,
          fluidMl: 0,
          notes: `Take 10m before ${climb.category} ascent`
        });
      }
    }

    // If it's a long sustained climb (>= 5km), place a mid-climb gel at a flatter segment
    if (cLengthM >= (cfg.longClimbDistThresholdM || 5000)) {
      const midPointM = cStartM + (cLengthM * 0.5);
      const safeMidM = findNearestSafeWindow(points, midPointM, 1200, 'nearest');
      const hasMidItem = [...items, ...climbFeeds].some(it => Math.abs(it.distM - safeMidM) < 3000);
      if (!hasMidItem) {
        climbFeeds.push({
          id: generateFuelId(),
          distM: Math.round(safeMidM),
          name: 'Climb Gel',
          type: 'gel',
          icon: FUEL_PRESETS.gel.icon,
          carbsG: prod.gelCarbs || 25,
          fluidMl: 0,
          notes: 'Keep glucose topped during long grind'
        });
      }
    }
  }

  // 3. Carb cadence. `coveredSec` is the riding time the carbs so far last for at the target
  // rate; each feed belongs in the middle of the time it covers.
  const lastsSec = carbsG => (carbsG / targetCarbsPerHour) * 3600;
  const gapAfterSec = carbsG => Math.max(MIN_FEED_GAP_SEC, FEED_GAP_SHARE * lastsSec(carbsG));
  const isClimbFeed = new Set(climbFeeds);
  const maxLeadSec = it => (it.type === 'caff_gel' ? MAX_LEAD_BIG_CLIMB_SEC : MAX_LEAD_SEC);
  const leadSec = (it, covered) => covered + lastsSec(it.carbsG) / 2 - tAt(it.distM);

  const anchors = [...items, ...climbFeeds].sort((a, b) => a.distM - b.distM);
  const plan = [];
  const lastFeedSec = tAt(Math.max(0, totalDistM - NO_FEED_BEFORE_FINISH_M));
  let coveredSec = 0;
  let earliestSec = FIRST_FEED_SEC;
  let lastDrinkSec = 0;
  let cadenceCount = 0;
  let gelCount = 0;
  let lastCadenceType = '';

  const take = (item, sec) => {
    plan.push(item);
    coveredSec += lastsSec(item.carbsG);
    if (item.carbsG > 0) earliestSec = sec + gapAfterSec(item.carbsG);
    if (item.fluidMl > 0) lastDrinkSec = sec;
  };

  const mix = { type: 'bottle_mix', name: 'Carb Mix', carbsG: prod.bottleCarbs || 40, fluidMl: prod.bottleFluidMl || 500, notes: 'Steady sips every 15 mins' };
  const gel = { type: 'gel', name: 'Gel', carbsG: prod.gelCarbs || 25, fluidMl: 0, notes: 'Instant carb replenishment' };
  // Due now rather than at the next feed when now is closer to the planned rhythm
  const drinkDue = sec => sec - lastDrinkSec + lastsSec(mix.carbsG) / 2 >= DRINK_EVERY_SEC;

  /** A climb feed becomes a drink with the same purpose when one is due (caffeine stays a gel). */
  const asDrinkIfDue = it => {
    if (!isClimbFeed.has(it) || it.type === 'caff_gel' || !drinkDue(tAt(it.distM))) return it;
    const climbName = it.name.match(/\(.*\)$/);
    return { ...it, ...mix, name: climbName ? `${mix.name} ${climbName[0]}` : mix.name, icon: FUEL_PRESETS.bottle_mix.icon };
  };

  const nextProduct = (sec, nextAnchor) => {
    const drinkAhead = nextAnchor && nextAnchor.fluidMl > 0 && tAt(nextAnchor.distM) - sec < DRINK_EVERY_SEC / 2;
    if (drinkDue(sec) && !drinkAhead) return mix;
    if (pacing.distAt(sec) / totalDistM < 0.35 && lastCadenceType !== 'bar') {
      return { type: 'bar', name: 'Bar', carbsG: prod.barCarbs || 35, fluidMl: 0, notes: 'Eat early while intensity is moderate' };
    }
    const isHc = gelCount % 3 === 2 || lastsSec(gel.carbsG) < MIN_GEL_DURATION_SEC;
    return isHc
      ? { type: 'gel_high_carb', name: 'HC Gel', carbsG: prod.hcGelCarbs || 40, fluidMl: 0, notes: 'Instant carb replenishment' }
      : gel;
  };
  /** How far total intake would miss the target if this were the last feed. */
  const missSec = product => Math.abs(coveredSec + lastsSec(product.carbsG) - pacing.totalSec);

  /** Adds cadence feeds up to the next anchor (or the finish). */
  const fillUntil = nextAnchor => {
    const anchorSec = nextAnchor ? tAt(nextAnchor.distM) : lastFeedSec;
    while (cadenceCount < MAX_CADENCE_FEEDS) {
      let product = nextProduct(Math.max(earliestSec, coveredSec), nextAnchor);
      const isLastFeed = coveredSec + lastsSec(product.carbsG) > pacing.totalSec;
      if (isLastFeed && missSec(gel) < missSec(product)) product = gel;
      let sec = Math.max(earliestSec, coveredSec + lastsSec(product.carbsG) / 2);
      // The last feed may move forward to stay clear of the finish
      if (!nextAnchor && sec > lastFeedSec && sec <= pacing.totalSec && lastFeedSec >= earliestSec) sec = lastFeedSec;
      // Leave the slot to an anchor with carbs when both don't fit
      const anchorHasCarbs = nextAnchor && nextAnchor.carbsG > 0;
      const limitSec = Math.min(lastFeedSec, anchorSec - (anchorHasCarbs ? gapAfterSec(product.carbsG) : 0));
      if (sec > limitSec) return;
      if (anchorHasCarbs && leadSec(nextAnchor, coveredSec + lastsSec(product.carbsG)) > maxLeadSec(nextAnchor)) return;

      // Prefer safe terrain nearby, without crowding the previous feed or passing the limit
      let distM = pacing.distAt(sec);
      if (detectTerrainHazard(points, distM, climbs, cfg).isHazard) {
        const safeM = ['backward', 'forward']
          .map(direction => findNearestSafeWindow(points, distM, 2000, direction))
          .find(d => d !== distM && tAt(d) >= earliestSec && tAt(d) <= limitSec);
        if (safeM !== undefined) distM = safeM;
      }

      take({ id: generateFuelId(), distM: Math.round(distM), icon: FUEL_PRESETS[product.type].icon, ...product }, tAt(distM));
      cadenceCount++;
      if (product.type.startsWith('gel')) gelCount++;
      lastCadenceType = product.type;
    }
  };

  for (const anchor of anchors) {
    fillUntil(anchor);
    const feed = asDrinkIfDue(anchor);
    if (isClimbFeed.has(anchor) && leadSec(feed, coveredSec) > maxLeadSec(anchor)) continue;
    take(feed, tAt(feed.distM));
  }
  fillUntil(null);
  plan.sort((a, b) => a.distM - b.distM);

  // 4. Plain water for stretches the carb feeds leave dry (low targets, many caffeine gels)
  const drinkTimes = [0, ...plan.filter(it => it.fluidMl > 0).map(it => tAt(it.distM)), pacing.totalSec];
  for (let i = 1; i < drinkTimes.length; i++) {
    const drySec = drinkTimes[i] - drinkTimes[i - 1];
    const extra = Math.min(MAX_CADENCE_FEEDS, Math.ceil(drySec / MAX_DRY_SEC) - 1);
    for (let n = 1; n <= extra; n++) {
      const distM = findNearestSafeWindow(points, pacing.distAt(drinkTimes[i - 1] + (drySec * n) / (extra + 1)), 2000, 'backward');
      plan.push({
        id: generateFuelId(),
        distM: Math.round(distM),
        name: 'Water',
        type: 'water',
        icon: FUEL_PRESETS.water.icon,
        carbsG: 0,
        fluidMl: prod.bottleFluidMl || 500,
        notes: 'Keep drinking between feeds'
      });
    }
  }
  plan.sort((a, b) => a.distM - b.distM);

  // Compute elapsed time (with optional aid station stop time) and terrain hazard info
  const stopMinutesPerStation = cfg.aidStationStopMin || 0;

  return plan.map(item => {
    let stopSec = 0;
    if (stopMinutesPerStation > 0) {
      const priorStations = plan.filter(it => it.isAidStation && it.distM < item.distM).length;
      stopSec = priorStations * (stopMinutesPerStation * 60);
    }
    const timeSec = Math.round(tAt(item.distM) + stopSec);
    const hazard = detectTerrainHazard(points, item.distM, climbs, cfg);
    return {
      ...item,
      timeSec,
      timeStr: formatElapsedSeconds(timeSec),
      grade: hazard.grade,
      isHazard: hazard.isHazard,
      hazardType: hazard.type,
      hazardMessage: hazard.message
    };
  });
}

/**
 * Calculates hourly carbohydrate distribution and pacing stats.
 *
 * @param {Array<Object>} items - Fuel items
 * @param {number} totalDistM - Total track distance in meters
 * @param {number} avgSpeedKmh - Average speed in km/h
 * @param {import('./pacing.js').Pacing} [pacing] - Pacing model; defaults to constant speed
 * @returns {{ hours: Array<{hour: number, carbsG: number, fluidMl: number, itemsCount: number}>, totalCarbsG: number, avgCarbsPerHour: number, totalFluidMl: number }}
 */
export function calculateHourlyIntake(items = [], totalDistM = 0, avgSpeedKmh = 25, pacing = null) {
  const safeSpeed = Math.max(5, avgSpeedKmh || 25);
  const timeAt = pacing ? pacing.timeAt : distM => distToElapsedSeconds(distM, safeSpeed);
  const durationHours = pacing ? pacing.totalSec / 3600 : (totalDistM / 1000) / safeSpeed;
  const totalHours = Math.max(1, Math.ceil(durationHours));
  const hours = [];

  for (let h = 1; h <= totalHours; h++) {
    hours.push({
      hour: h,
      carbsG: 0,
      fluidMl: 0,
      itemsCount: 0
    });
  }

  let totalCarbsG = 0;
  let totalFluidMl = 0;

  for (const it of items) {
    const sec = timeAt(it.distM);
    const hIdx = Math.min(totalHours - 1, Math.floor(sec / 3600));
    const carbs = it.carbsG || 0;
    const fluid = it.fluidMl || 0;

    hours[hIdx].carbsG += carbs;
    hours[hIdx].fluidMl += fluid;
    hours[hIdx].itemsCount += 1;

    totalCarbsG += carbs;
    totalFluidMl += fluid;
  }

  const avgCarbsPerHour = durationHours > 0 ? Math.round(totalCarbsG / durationHours) : 0;

  return {
    hours,
    totalCarbsG,
    avgCarbsPerHour,
    totalFluidMl
  };
}
