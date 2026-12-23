/**
 * Coordinate downsampling and peak-preserving profile curve simplification for compact payloads.
 *
 * @module share/simplify
 */

/**
 * Smartly downsamples coordinates while preserving endpoints and elevation extrema.
 *
 * @param {Array<[number, number, number]|{lat:number, lon:number, ele:number}>} coords - Route coordinates
 * @param {number} [targetPoints=180] - Target points budget
 * @returns {Array<[number, number, number]>} Downsampled coordinates array
 */
export function downsampleCoords(coords, targetPoints = 180) {
  if (!coords || coords.length === 0) return [];

  const getLat = c => Array.isArray(c) ? c[0] : (c.lat || 0);
  const getLon = c => Array.isArray(c) ? c[1] : (c.lon || 0);
  const getEle = c => Array.isArray(c) ? (c[2] !== undefined ? c[2] : 0) : (c.ele !== undefined ? c.ele : 0);

  const N = coords.length;
  if (N <= targetPoints) {
    return coords.map(c => [
      Math.round(getLat(c) * 100000) / 100000,
      Math.round(getLon(c) * 100000) / 100000,
      Math.round(getEle(c) * 10) / 10
    ]);
  }

  let minIdx = 0, maxIdx = 0;
  let minEle = getEle(coords[0]), maxEle = minEle;

  for (let i = 1; i < N; i++) {
    const e = getEle(coords[i]);
    if (e < minEle) { minEle = e; minIdx = i; }
    if (e > maxEle) { maxEle = e; maxIdx = i; }
  }

  const indicesSet = new Set([0, N - 1, minIdx, maxIdx]);

  for (let i = 1; i < N - 1; i++) {
    const prevE = getEle(coords[i - 1]);
    const currE = getEle(coords[i]);
    const nextE = getEle(coords[i + 1]);
    if ((currE >= prevE && currE > nextE && Math.abs(currE - prevE) >= 3) ||
        (currE <= prevE && currE < nextE && Math.abs(currE - prevE) >= 3)) {
      indicesSet.add(i);
    }
  }

  const step = (N - 1) / (targetPoints - 1);
  for (let i = 0; i < targetPoints; i++) {
    indicesSet.add(Math.round(i * step));
  }

  let sortedIndices = Array.from(indicesSet).sort((a, b) => a - b);
  if (sortedIndices.length > targetPoints) {
    const mustKeep = new Set([0, N - 1, minIdx, maxIdx]);
    const subStep = (sortedIndices.length - 1) / (targetPoints - 1);
    const reducedSet = new Set(mustKeep);
    for (let i = 0; i < targetPoints; i++) {
      reducedSet.add(sortedIndices[Math.round(i * subStep)]);
    }
    sortedIndices = Array.from(reducedSet).sort((a, b) => a - b);
  }

  return sortedIndices.map(i => {
    const c = coords[i];
    return [
      Math.round(getLat(c) * 100000) / 100000,
      Math.round(getLon(c) * 100000) / 100000,
      Math.round(getEle(c) * 10) / 10
    ];
  });
}

/** Index of the value closest to `d` in a non-decreasing list. */
function nearestIndex(sorted, d) {
  let lo = 0;
  let hi = sorted.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= d) lo = mid; else hi = mid;
  }
  return d - sorted[lo] <= sorted[hi] - d ? lo : hi;
}

/**
 * Simplifies a distance-elevation profile to the points that matter most: starting from
 * start, finish, lowest and highest point and any given landmarks, it keeps adding the
 * point the straight lines between the chosen ones miss by most, until all are within
 * epsilon or the budget is used up.
 *
 * @param {Array<{dist: number, ele?: number, smoothEle?: number}>} points - Track points
 * @param {number} [maxPoints=75] - Maximum point budget (at least 4)
 * @param {number} [epsilon=2.0] - Elevation tolerance in meters
 * @param {number[]} [landmarksM=[]] - Distances to keep a point at, most important first (up to half the budget)
 * @returns {Array<[number, number]>} Simplified array of [distMeters, eleMeters]
 */
export function simplifyProfileCurve(points, maxPoints = 75, epsilon = 2.0, landmarksM = []) {
  const pts = points || [];
  const dists = pts.map(p => p.dist || 0);
  const eles = pts.map(p => (p.ele !== undefined ? p.ele : p.smoothEle) || 0);
  const pick = i => [Math.round(dists[i]), Math.round(eles[i] * 10) / 10];
  if (pts.length <= 2) return pts.map((_, i) => pick(i));

  let minIdx = 0, maxIdx = 0;
  for (let i = 1; i < eles.length; i++) {
    if (eles[i] < eles[minIdx]) minIdx = i;
    if (eles[i] > eles[maxIdx]) maxIdx = i;
  }

  /** The stretch between two chosen points, with the point its straight line misses by most. */
  const stretch = (from, to) => {
    const span = dists[to] - dists[from];
    const slope = span > 0 ? (eles[to] - eles[from]) / span : 0;
    let error = 0;
    let worst = -1;
    for (let i = from + 1; i < to; i++) {
      const miss = Math.abs(eles[i] - eles[from] - slope * (dists[i] - dists[from]));
      if (miss > error) {
        error = miss;
        worst = i;
      }
    }
    return { from, to, error, worst };
  };

  const kept = landmarksM.slice(0, Math.floor(maxPoints / 2)).map(d => nearestIndex(dists, d));
  const landmarks = [...new Set([0, minIdx, maxIdx, pts.length - 1, ...kept])].sort((a, b) => a - b);
  const stretches = landmarks.slice(1).map((to, i) => stretch(landmarks[i], to));
  while (stretches.length + 1 < maxPoints) {
    let k = 0;
    for (let i = 1; i < stretches.length; i++) if (stretches[i].error > stretches[k].error) k = i;
    const { from, to, error, worst } = stretches[k];
    if (error <= epsilon) break;
    stretches.splice(k, 1, stretch(from, worst), stretch(worst, to));
  }
  return [pick(0), ...stretches.map(st => pick(st.to))];
}
