// battle.training Armor controller — original design for Season 3 ("Combined Arms", s3.x).
//
// Strategy in one paragraph: win the centre fight, then bank the objective economy.
// Three MBTs (see draft) take the heavy centre (weight 4, opens at tick ~500) and fight
// from inside/near its radius with front armour to the threat, halted before firing
// (Season 3 move dispersion is 0 when steady); once the centre is secure and quiet,
// fighters rotate out to the flanks while one hull stays on the point. The role system
// also handles APC/scout/support drafts (2x capture, spotting) if costs ever change.
// All fire is focus fire on one scored target with target leading,
// a friendly-fire lane check, and ammo discipline (MBT main gun is finite in S3).
//
// Navigation: hello() runs Dijkstra distance fields (4-connected, cost from
// h.rules.terrainSpeed[class] — buildings are class 8 with speed 0, never hard-coded)
// from every objective and both spawns. Units follow parent pointers with a
// line-of-sight lookahead, so they route around buildings/rivers instead of scraping
// along them. Per-tick work is a few small loops over units/contacts: well inside the
// QuickJS budget. No network, no clock, no randomness: pure logic over the observation.
//
// Draft is chosen from the map: see draft() below.

const FP = 65536;
const FULL = 4096;

let R = null;          // rules
let MAP = null;        // map
let SIDE = 0;
let OBJS = [];         // objectives from hello (same order as tick observations)
let FIELDS = [];       // per-objective {dist:Float64Array, parent:Int32Array}
let SPAWN_FIELD = null;
let ESPAWN_FIELD = null;
let CENTRE = 0;        // index of heaviest objective
let HOME = -1;         // index of flank nearest our spawn
let EHOME = -1;        // index of flank nearest enemy spawn
let SPAWN = [0, 0];    // our spawn, FP
let ESPAWN = [0, 0];   // enemy spawn, FP
let ROLES = new Map(); // unit id -> {role, slot}
let memory = new Map();// enemy id -> {kind,x,y,heading,speed,hpFrac,tick}
let unitState = new Map(); // unit id -> {stuck, backoffUntil, backoffSteer}
let lastSay = -1000;

// ---------- small helpers ----------
const clamp = (v, a, b) => v < a ? a : v > b ? b : v;
const dist = (ax, ay, bx, by) => Math.hypot(bx - ax, by - ay);
const angleTo = (ax, ay, bx, by) => Math.round(Math.atan2(by - ay, bx - ax) / (2 * Math.PI) * FULL) & (FULL - 1);
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
const tileOf = (v) => Math.floor(v / FP);
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  return (R.terrainSpeed[MAP.terrain[ty * MAP.width + tx]] ?? 0) > 0;
}
function segmentClear(ax, ay, bx, by) {
  const d = dist(ax, ay, bx, by);
  const steps = Math.max(1, Math.ceil(d / (FP * 0.4)));
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    if (!passableTile(tileOf(ax + (bx - ax) * t), tileOf(ay + (by - ay) * t))) return false;
  }
  return true;
}

// ---------- navigation fields (hello-time) ----------
let COST = null; // per-tile enter cost, Infinity = impassable (built once per map)
function buildCostGrid() {
  const W = MAP.width, H = MAP.height, N = W * H;
  COST = new Float64Array(N).fill(Infinity);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const sp = R.terrainSpeed[MAP.terrain[y * W + x]] ?? 0;
    if (sp <= 0) continue;
    // clearance penalty: tiles hugging impassable terrain cost extra, so routes keep
    // hulls off building corners (corner rule) instead of grinding along walls.
    const nearWall = !passableTile(x + 1, y) || !passableTile(x - 1, y) ||
                     !passableTile(x, y + 1) || !passableTile(x, y - 1);
    COST[y * W + x] = FP / sp + (nearWall ? 0.45 : 0);
  }
}
function buildField(sx, sy) {
  const W = MAP.width, H = MAP.height, N = W * H;
  const distArr = new Float64Array(N).fill(Infinity);
  const parent = new Int32Array(N).fill(-1);
  let seed = -1, bestD = Infinity;
  for (let r = 0; r < 12 && seed < 0; r++)
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      const x = sx + dx, y = sy + dy;
      if (x >= 0 && y >= 0 && x < W && y < H && COST[y * W + x] < Infinity &&
          dx * dx + dy * dy < bestD) { bestD = dx * dx + dy * dy; seed = y * W + x; }
    }
  if (seed < 0) return { dist: distArr, parent };
  // Dijkstra, binary heap in preallocated typed arrays (hello budget is tight in QuickJS)
  const heap = new Int32Array(N), heapKey = new Float64Array(N);
  let heapLen = 0;
  const push = (node, key) => {
    let i = heapLen++;
    heap[i] = node; heapKey[i] = key;
    while (i > 0) { const p = (i - 1) >> 1; if (heapKey[p] <= heapKey[i]) break;
      const tn = heap[p]; heap[p] = heap[i]; heap[i] = tn;
      const tk = heapKey[p]; heapKey[p] = heapKey[i]; heapKey[i] = tk; i = p; }
  };
  distArr[seed] = 0; push(seed, 0);
  while (heapLen > 0) {
    const cur = heap[0];
    heapLen--;
    if (heapLen > 0) {
      heap[0] = heap[heapLen]; heapKey[0] = heapKey[heapLen];
      let i = 0;
      for (;;) { let l = 2 * i + 1, r = l + 1, m = i;
        if (l < heapLen && heapKey[l] < heapKey[m]) m = l;
        if (r < heapLen && heapKey[r] < heapKey[m]) m = r;
        if (m === i) break;
        const tn = heap[m]; heap[m] = heap[i]; heap[i] = tn;
        const tk = heapKey[m]; heapKey[m] = heapKey[i]; heapKey[i] = tk; i = m; }
    }
    const cd = distArr[cur];
    const cx = cur % W;
    // 4-connected neighbours, unrolled
    if (cx + 1 < W) { const ni = cur + 1, nd = cd + COST[ni];
      if (nd < distArr[ni]) { distArr[ni] = nd; parent[ni] = cur; push(ni, nd); } }
    if (cx > 0) { const ni = cur - 1, nd = cd + COST[ni];
      if (nd < distArr[ni]) { distArr[ni] = nd; parent[ni] = cur; push(ni, nd); } }
    if (cur + W < N) { const ni = cur + W, nd = cd + COST[ni];
      if (nd < distArr[ni]) { distArr[ni] = nd; parent[ni] = cur; push(ni, nd); } }
    if (cur - W >= 0) { const ni = cur - W, nd = cd + COST[ni];
      if (nd < distArr[ni]) { distArr[ni] = nd; parent[ni] = cur; push(ni, nd); } }
  }
  return { dist: distArr, parent };
}

// Waypoint toward a goal: follow the field's parent chain with lookahead smoothing.
function fieldWaypoint(u, field, goalX, goalY) {
  const W = MAP.width;
  let cur = tileOf(u.y) * W + tileOf(u.x);
  if (cur < 0 || cur >= W * MAP.height || !isFinite(field.dist[cur])) return [goalX, goalY];
  if (dist(u.x, u.y, goalX, goalY) < FP * 7 && segmentClear(u.x, u.y, goalX, goalY)) return [goalX, goalY];
  // walk parents, remembering the furthest ancestor we can drive to in a straight line
  let wp = null, node = cur;
  for (let step = 0; step < 9; step++) {
    const p = field.parent[node];
    if (p < 0) break;
    const px = (p % W) * FP + FP / 2, py = ((p / W) | 0) * FP + FP / 2;
    if (segmentClear(u.x, u.y, px, py)) { wp = [px, py]; node = p; }
    else break;
  }
  if (wp) return wp;
  const p = field.parent[cur];
  if (p >= 0) return [(p % W) * FP + FP / 2, ((p / W) | 0) * FP + FP / 2];
  return [goalX, goalY];
}

// ---------- draft ----------
// Draft chosen by local round-robin (see README): three MBTs beat every combined-arms
// mix we tested against the house bots. Reasoning: the centre (weight 4) is decided by
// a hull fight at ~10-23 tiles, where MBT front armour (20) shrugs off light guns and
// three 45-damage main guns focus-fire anything down; an APC's 2x capture only pays
// while uncontested, and it loses the contest. Drones cannot capture in Season 3, so
// having no anti-air costs elimination wins, not objective wins. Fallbacks keep the
// controller legal if a future ruleset changes costs/roster.
function pickDraft(h) {
  const d = h.draft;
  if (!d) return undefined;
  const candidates = [
    ["mbt", "mbt", "mbt"],
    ["mbt", "mbt", "apc"],
    ["mbt", "apc", "apc", "scout"],
    ["mbt", "mbt", "scout", "scout"],
  ];
  for (const pick of candidates) {
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    if (pick.length >= d.min && pick.length <= d.max && cost <= d.budget &&
        pick.every(k => d.roster.includes(k))) return pick;
  }
  return undefined;
}

// ---------- roles & posts ----------
function assignRoles(units) {
  ROLES = new Map();
  const by = (kind) => units.filter(u => u.kind === kind);
  const apcs = by("apc"), mbts = by("mbt"), scouts = by("scout"), drones = by("drone");
  const missiles = by("missile"), artys = by("artillery"), engs = by("engineer");
  let slot = 0;
  const set = (u, role) => { if (u && !ROLES.has(u.id)) ROLES.set(u.id, { role, slot: slot++ }); };
  // centre capturer: APC first (2x), else MBT, else anything ground
  set(apcs[0] || mbts[0] || engs[0] || scouts[0], "capturer");
  for (const u of mbts) set(u, "fighter");
  // home flank: second APC doubles it too; else a scout; only if we have spares
  if (apcs[1]) set(apcs[1], "home");
  else if (scouts[0] && units.length >= 4) set(scouts[0], "home");
  for (const u of scouts) set(u, "spotter");
  for (const u of drones) set(u, "spotter");
  for (const u of apcs) set(u, "fighter");
  for (const u of engs) set(u, "engineer");
  for (const u of missiles) set(u, "support");
  for (const u of artys) set(u, "support");
  for (const u of units) set(u, "fighter");
}

// Post (goal point) for a role, as FP coordinates. Offsets are toward/away from our
// spawn so capturers sit on our half of the radius and fighters screen the enemy side.
function postFor(role, slot, o) {
  const c = OBJS[CENTRE];
  const toUs = Math.atan2(SPAWN[1] - c.y, SPAWN[0] - c.x);
  const toEnemy = toUs + Math.PI;
  const at = (obj, ang, frac) => [
    Math.round(obj.x + Math.cos(ang) * obj.radius * frac),
    Math.round(obj.y + Math.sin(ang) * obj.radius * frac),
  ];
  switch (role) {
    case "capturer": return at(c, toUs, 0.30);
    case "fighter": return at(c, toEnemy + (slot % 2 ? 0.65 : -0.65), 0.72);
    case "engineer": return at(c, toEnemy, 0.55);
    case "home": return HOME >= 0 ? [OBJS[HOME].x, OBJS[HOME].y] : at(c, toUs, 0.5);
    case "spotter": return [
      Math.round(c.x + Math.cos(toEnemy + 0.9) * FP * 13),
      Math.round(c.y + Math.sin(toEnemy + 0.9) * FP * 13),
    ];
    case "support": return [
      Math.round(c.x + Math.cos(toUs) * FP * 17),
      Math.round(c.y + Math.sin(toUs) * FP * 17),
    ];
    default: return [c.x, c.y];
  }
}
function fieldForRole(role) {
  if (role === "home" && HOME >= 0) return FIELDS[HOME];
  if (role === "support") return FIELDS[CENTRE];
  return FIELDS[CENTRE];
}

// ---------- driving ----------
function drive(u, spec, order, goalX, goalY, field, faceAngle, speedCap) {
  const dGoal = dist(u.x, u.y, goalX, goalY);
  if (dGoal < FP * 0.9) {
    order.throttle = 0;
    if (faceAngle !== null && faceAngle !== undefined) {
      const d = angDiff(u.heading, faceAngle);
      order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
    }
    return true; // arrived
  }
  let wp = field ? fieldWaypoint(u, field, goalX, goalY) : [goalX, goalY];
  // local obstacle fan if the straight line to the waypoint is blocked (combat moves)
  if (!segmentClear(u.x, u.y, wp[0], wp[1])) {
    const want = angleTo(u.x, u.y, wp[0], wp[1]);
    for (const off of [0, 300, -300, 600, -600, 900, -900, 1200, -1200]) {
      const a = (want + off) & (FULL - 1), rad = a / FULL * 2 * Math.PI;
      const px = u.x + Math.cos(rad) * FP * 2.2, py = u.y + Math.sin(rad) * FP * 2.2;
      if (passableTile(tileOf(px), tileOf(py)) && segmentClear(u.x, u.y, px, py)) { wp = [px, py]; break; }
    }
  }
  const want = angleTo(u.x, u.y, wp[0], wp[1]);
  const d = angDiff(u.heading, want);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  const align = Math.cos(d / FULL * 2 * Math.PI);
  let thr = align > 0.85 ? FP : align > 0.3 ? FP * 0.65 : align > -0.3 ? FP * 0.3 : FP * 0.12;
  if (dGoal < FP * 3) thr = Math.min(thr, FP * 0.45); // ease into the post, don't overshoot the radius
  order.throttle = Math.round(Math.min(thr, speedCap ?? FP));
  return false;
}

// Reverse while keeping front armour toward the threat.
function reverseAway(u, spec, order, threat, tiles) {
  const face = angleTo(u.x, u.y, threat.x, threat.y);
  const d = angDiff(u.heading, face);
  order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
  order.throttle = Math.abs(d) > 700 ? 0 : -FP;
}

// ---------- fire control ----------
const KIND_VALUE = { mbt: 50, missile: 46, artillery: 44, apc: 34, engineer: 26, scout: 24, drone: 14 };
function canDamage(u, spec, c) {
  const cs = R.units[c.kind];
  if (!cs) return false;
  if (cs.air) return !!(spec.gun.antiAir || (spec.secondary && spec.secondary.antiAir));
  return spec.gun.mode !== "none" || !!spec.secondary;
}
function pickFocus(o, alive) {
  let best = null, bestScore = -Infinity;
  const c = OBJS[CENTRE];
  for (const ct of o.contacts) {
    let score = KIND_VALUE[ct.kind] ?? 20;
    score += (1 - ct.hpFrac / FP) * 55;                    // finish wounded hulls
    if (dist(ct.x, ct.y, c.x, c.y) < c.radius) score += 45; // contesting the centre
    let nearest = Infinity, inRange = 0;
    for (const u of alive) {
      const d = dist(u.x, u.y, ct.x, ct.y);
      nearest = Math.min(nearest, d);
      const spec = R.units[u.kind];
      if (canDamage(u, spec, ct) && spec.gun.maxRange && d <= spec.gun.maxRange) inRange++;
    }
    score += inRange * 9 - nearest / FP * 0.7;
    if (score > bestScore) { bestScore = score; best = ct; }
  }
  return best;
}
function leadPoint(u, spec, c) {
  const shell = spec.gun.shellSpeed || FP * 2;
  const flight = clamp(dist(u.x, u.y, c.x, c.y) / shell, 0, 30);
  const rad = c.heading / FULL * 2 * Math.PI;
  return [
    Math.round(c.x + Math.cos(rad) * c.speed * flight),
    Math.round(c.y + Math.sin(rad) * c.speed * flight),
  ];
}
function laneBlocked(u, tx, ty, alive) {
  // friendly fire: never shoot through a friendly hull, and mind MBT splash
  for (const f of alive) {
    if (f.id === u.id || R.units[f.kind].air) continue;
    const vx = tx - u.x, vy = ty - u.y;
    const len2 = vx * vx + vy * vy;
    if (!len2) continue;
    const t = clamp(((f.x - u.x) * vx + (f.y - u.y) * vy) / len2, 0, 1);
    const px = u.x + vx * t, py = u.y + vy * t;
    if (t > 0.05 && dist(f.x, f.y, px, py) < FP * 1.05) return true;
    if (dist(f.x, f.y, tx, ty) < FP * 1.6) return true;
  }
  return false;
}

function fireControl(u, spec, order, o, alive, focus, threat) {
  const gun = spec.gun;
  // choose this unit's target: the focus if we can hurt it, else best own target
  let target = null;
  const usable = (c) => c && canDamage(u, spec, c);
  if (usable(focus)) target = focus;
  else {
    let bs = -Infinity;
    for (const c of o.contacts) {
      if (!usable(c)) continue;
      const s = (KIND_VALUE[c.kind] ?? 20) + (1 - c.hpFrac / FP) * 40 - dist(u.x, u.y, c.x, c.y) / FP;
      if (s > bs) { bs = s; target = c; }
    }
  }
  if (!target) {
    // pre-aim turret at the freshest memory / enemy approach
    let fresh = null;
    for (const m of memory.values()) if (!fresh || m.tick > fresh.tick) fresh = m;
    if (fresh && o.tick - fresh.tick < 300 && gun.mode === "direct")
      order.aimAt = [fresh.x, fresh.y];
    else if (gun.mode === "direct")
      order.aimAt = [ESPAWN[0], ESPAWN[1]];
    return null;
  }
  const d = dist(u.x, u.y, target.x, target.y);

  if (gun.lockTicks) { // missile carrier: feed target every tick, fire when locked
    if (d >= (gun.minRange || 0) && d <= gun.maxRange * 1.05) {
      order.target = target.id;
      order.aimAt = [target.x, target.y];
      if (u.lockTicks >= gun.lockTicks && u.reload === 0 && u.ammo !== 0 &&
          d >= gun.minRange && d <= gun.maxRange) order.fire = true;
    }
    return target;
  }
  if (gun.mode === "indirect") { // artillery
    if (u.reload === 0 && u.ammo !== 0 && d >= gun.minRange && d <= gun.maxRange) {
      const flightTicks = 40 + d / FP; // 2s + 0.05s/tile at 20Hz
      const rad = target.heading / FULL * 2 * Math.PI;
      const tx = Math.round(target.x + Math.cos(rad) * target.speed * flightTicks);
      const ty = Math.round(target.y + Math.sin(rad) * target.speed * flightTicks);
      let friendlyNear = false;
      for (const f of alive) if (dist(f.x, f.y, tx, ty) < FP * 5) friendlyNear = true;
      const worthwhile = target.speed < FP * 0.06 || target.hpFrac < FP * 0.6 ||
        dist(target.x, target.y, OBJS[CENTRE].x, OBJS[CENTRE].y) < OBJS[CENTRE].radius;
      if (!friendlyNear && worthwhile) order.fire = [tx, ty];
    }
    if (spec.secondary && u.reload2 === 0 && threat && dist(u.x, u.y, threat.x, threat.y) <= spec.secondary.maxRange)
      order.fire = true;
    return target;
  }
  if (gun.mode === "direct") {
    const [tx, ty] = leadPoint(u, spec, target);
    order.aimAt = [tx, ty];
    if (u.reload !== 0 || d > gun.maxRange) return target;
    if (u.ammo === 0) return target;
    // ammo discipline: last rounds only for close / wounded / high-value targets
    if (u.ammo > 0 && u.ammo <= 3 && d > FP * 19 && target.hpFrac > FP * 0.55) return target;
    // dispersion discipline: a moving hull throws the shot; brake first unless point-blank
    const speedFrac = Math.abs(u.speed) / Math.max(1, spec.maxSpeed);
    if (speedFrac > 0.18 && d > FP * 7.5) return target;
    // alignment discipline: allowed error shrinks with range (hull radius ~0.6 tile)
    const alignErr = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, tx, ty)));
    const allowed = clamp(300 / Math.max(4, d / FP), 9, 60);
    if (alignErr > allowed) return target;
    if (laneBlocked(u, tx, ty, alive)) return target;
    // light guns vs MBT front armour do minimum damage: only shoot if it can matter
    if ((u.kind === "scout" || u.kind === "apc") && target.kind === "mbt" &&
        target.hpFrac > FP * 0.12 && d > FP * 6) {
      // still fire if nothing better and we're already halted in position
      if (speedFrac > 0.05) return target;
    }
    order.fire = true;
    return target;
  }
  // no main gun (engineer MG): fires along hull
  if (spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
    const want = angleTo(u.x, u.y, target.x, target.y);
    if (Math.abs(angDiff(u.heading, want)) <= (spec.secondary.aimTolerance || 200)) order.fire = true;
  }
  return target;
}

// ---------- main ----------
globalThis.controller = {
  draft(h) { return pickDraft(h); },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    OBJS = h.objectives || [];
    memory = new Map(); unitState = new Map(); lastSay = -1000;
    const sp = MAP.spawns[SIDE], esp = MAP.spawns[1 - SIDE];
    SPAWN = [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2];
    ESPAWN = [esp[0] * FP + FP / 2, esp[1] * FP + FP / 2];
    CENTRE = 0;
    for (let i = 0; i < OBJS.length; i++) if (OBJS[i].weight > OBJS[CENTRE].weight) CENTRE = i;
    HOME = -1; EHOME = -1;
    let hd = Infinity, ed = Infinity;
    for (let i = 0; i < OBJS.length; i++) {
      if (i === CENTRE) continue;
      const dUs = dist(OBJS[i].x, OBJS[i].y, SPAWN[0], SPAWN[1]);
      const dThem = dist(OBJS[i].x, OBJS[i].y, ESPAWN[0], ESPAWN[1]);
      if (dUs < hd) { hd = dUs; HOME = i; }
      if (dThem < ed) { ed = dThem; EHOME = i; }
    }
    if (HOME === EHOME) EHOME = -1;
    buildCostGrid();
    FIELDS = OBJS.map(ob => buildField(tileOf(ob.x), tileOf(ob.y)));
    SPAWN_FIELD = buildField(sp[0], sp[1]);
    ESPAWN_FIELD = buildField(esp[0], esp[1]);
    assignRoles(h.units || []);
  },

  tick(o) {
    const alive = o.units.filter(u => u.alive);
    // contact memory
    const seen = new Set();
    for (const c of o.contacts) {
      seen.add(c.id);
      memory.set(c.id, { kind: c.kind, x: c.x, y: c.y, heading: c.heading, speed: c.speed, hpFrac: c.hpFrac, tick: o.tick });
    }
    for (const [id, m] of memory) if (o.tick - m.tick > 400) memory.delete(id);

    const focus = pickFocus(o, alive);
    const centre = OBJS[CENTRE];
    const centreState = o.objectives && o.objectives[CENTRE];
    const homeState = HOME >= 0 && o.objectives ? o.objectives[HOME] : null;
    const myScore = o.score[SIDE], theirScore = o.score[1 - SIDE];
    const opensAt = (R.objectives && R.objectives.centreOpensAt) || 0;
    const maxTicks = R.maxTicks || 4800;
    const lateGame = o.tick > maxTicks * 0.72;
    const behind = myScore < theirScore - 400;
    const centreSecure = centreState && centreState.owner === SIDE && centreState.state === "held";
    const anyContactNearCentre = o.contacts.some(c => dist(c.x, c.y, centre.x, centre.y) < FP * 26);
    // push decision: only leave the economy when it's banked or we're losing it
    const push = (centreSecure && !anyContactNearCentre && o.tick > opensAt + 600) ||
                 (lateGame && behind);
    const capturerAlive = alive.some(u => (ROLES.get(u.id) || {}).role === "capturer");

    const orders = [];
    for (const u of alive) {
      const spec = R.units[u.kind];
      const roleInfo = ROLES.get(u.id) || { role: "fighter", slot: 0 };
      let role = roleInfo.role;
      // if the capturer died, the nearest fighter takes over the radius
      if (!capturerAlive && role === "fighter" && u.kind !== "scout") role = "capturer";
      const order = { id: u.id };
      let st = unitState.get(u.id);
      if (!st) { st = { stuck: 0, backoffUntil: -1, backoffSteer: FP }; unitState.set(u.id, st); }

      // nearest armed threat
      let threat = null, threatD = Infinity;
      for (const c of o.contacts) {
        if (c.kind === "drone") continue;
        const d = dist(u.x, u.y, c.x, c.y);
        if (d < threatD) { threatD = d; threat = c; }
      }
      const hpFrac = u.hp / Math.max(1, u.maxHp);
      const inCentre = dist(u.x, u.y, centre.x, centre.y) < centre.radius;
      let [goalX, goalY] = postFor(role, roleInfo.slot, o);
      let field = fieldForRole(role);
      let face = angleTo(u.x, u.y, ESPAWN[0], ESPAWN[1]);
      if (threat) face = angleTo(u.x, u.y, threat.x, threat.y);
      let holdPosition = false;
      let reverse = false;

      // --- phase / role overrides ---
      if (u.ammo === 0 && (u.kind === "mbt" || u.kind === "missile" || u.kind === "artillery") &&
          role !== "capturer" && !anyContactNearCentre) {
        // dry gun and no fight: go resupply at spawn (parked, cold gun)
        goalX = SPAWN[0]; goalY = SPAWN[1]; field = SPAWN_FIELD;
        if (dist(u.x, u.y, SPAWN[0], SPAWN[1]) < FP * 2.2) holdPosition = true;
      } else if (push && (role === "fighter" || role === "spotter")) {
        // banked centre: raid their flank, then their spawn; capturer/home stay
        if (EHOME >= 0 && o.objectives[EHOME] && o.objectives[EHOME].owner !== SIDE) {
          goalX = OBJS[EHOME].x; goalY = OBJS[EHOME].y; field = FIELDS[EHOME];
        } else { goalX = ESPAWN[0]; goalY = ESPAWN[1]; field = ESPAWN_FIELD; }
      } else if (role === "home" && homeState && homeState.owner === SIDE &&
                 centreState && centreState.owner !== SIDE && o.tick > opensAt && !threat) {
        // home banked but centre lost: come help retake (scout/APC gun + contest)
        goalX = centre.x; goalY = centre.y; field = FIELDS[CENTRE];
        if (u.kind === "apc") { /* APC contesting centre is worth more than flank */ }
      }

      // --- combat stance ---
      const gunRange = spec.gun.maxRange || 0;
      if (threat && o.canMove) {
        if (u.kind === "scout" && role === "spotter") {
          // spot from outside MBT comfort, kite if pressed
          if (threatD < FP * 17) { goalX = u.x * 2 - threat.x; goalY = u.y * 2 - threat.y; field = null; }
          else if (threatD > FP * 27) { goalX = threat.x; goalY = threat.y; field = null; }
          else holdPosition = true;
        } else if (u.kind === "drone") {
          if (threatD < FP * 20) { goalX = u.x * 2 - threat.x; goalY = u.y * 2 - threat.y; field = null; }
          else holdPosition = true;
        } else if (role === "support") {
          const want = u.kind === "missile" ? FP * 24 : FP * 30;
          if (threatD < want - FP * 6) { goalX = u.x * 2 - threat.x; goalY = u.y * 2 - threat.y; field = null; }
          else holdPosition = true;
        } else if (role === "home" && HOME >= 0 &&
                   dist(u.x, u.y, OBJS[HOME].x, OBJS[HOME].y) < OBJS[HOME].radius) {
          // contest home from the far edge of the radius instead of duelling
          const away = Math.atan2(u.y - threat.y, u.x - threat.x);
          goalX = Math.round(OBJS[HOME].x + Math.cos(away) * OBJS[HOME].radius * 0.75);
          goalY = Math.round(OBJS[HOME].y + Math.sin(away) * OBJS[HOME].radius * 0.75);
          field = null;
          if (hpFrac < 0.3 && threat.kind === "mbt") { goalX = SPAWN[0]; goalY = SPAWN[1]; field = SPAWN_FIELD; }
        } else {
          // centre fight: stay in/near the radius, keep a sane range band, front to threat
          const wantMin = u.kind === "mbt" ? FP * 10 : FP * 8;
          const wantMax = u.kind === "mbt" ? FP * 23 : FP * 15;
          const atPost = dist(u.x, u.y, goalX, goalY) < FP * 2.5;
          if (threatD < wantMin && hpFrac < 0.55) reverse = true;
          else if (threatD > wantMax && !inCentre) { /* keep driving to post */ }
          else if (atPost || inCentre) {
            holdPosition = true;
          }
          // wounded fighter pulls back to standoff range, capturer stays (score)
          if (hpFrac < 0.28 && role === "fighter" && threatD < FP * 18) reverse = true;
        }
      }

      // artillery dodge overrides everything
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 4.2 && inc.ticks < 30) {
          const away = Math.atan2(u.y - inc.y, u.x - inc.x) + (u.id % 2 ? 0.7 : -0.7);
          goalX = Math.round(u.x + Math.cos(away) * FP * 7);
          goalY = Math.round(u.y + Math.sin(away) * FP * 7);
          field = null; holdPosition = false; reverse = false; dodging = true;
          break;
        }
      }

      // --- movement order ---
      if (!o.canMove) {
        // startup window: sending throttle/steer is refused; send neither
      } else if (o.tick < st.backoffUntil) {
        order.throttle = -Math.round(FP * 0.75);
        order.steer = st.backoffSteer;
      } else if (reverse && threat) {
        reverseAway(u, spec, order, threat, 6);
      } else if (holdPosition) {
        order.throttle = 0;
        const d = angDiff(u.heading, face);
        order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
      } else {
        // brake-to-fire: if the gun is about to be ready and a target is in range,
        // stop rolling so the shot leaves a steady hull
        const aboutToFire = spec.gun.mode === "direct" && u.reload <= 10 && focus &&
          dist(u.x, u.y, focus.x, focus.y) <= gunRange && canDamage(u, spec, focus);
        if (aboutToFire && Math.abs(u.speed) > spec.maxSpeed * 0.18 && !dodging) {
          order.throttle = 0;
          const d = angDiff(u.heading, face);
          order.steer = clamp(Math.round(d / Math.max(1, spec.turnRate) * FP), -FP, FP);
        } else {
          drive(u, spec, order, goalX, goalY, field, face, FP);
        }
      }
      // stuck detection -> back off and re-route
      if (o.canMove && (order.throttle || 0) > FP * 0.4 && Math.abs(u.speed) < spec.maxSpeed * 0.06 && !holdPosition)
        st.stuck++;
      else st.stuck = 0;
      if ((u.blocked || st.stuck > 26) && o.tick >= st.backoffUntil) {
        st.backoffUntil = o.tick + 13;
        st.backoffSteer = (u.id + (o.tick >> 4)) % 2 ? FP : -FP;
        st.stuck = 0;
      }

      // --- engineer abilities ---
      if (u.kind === "engineer" && u.charges) {
        if (u.charges.mine > 0 && inCentre && !threat && o.tick % 45 === 0)
          order.ability = "mine";
        else if (u.charges.smoke > 0 && threat && threatD < FP * 15 && hpFrac < 0.45)
          order.ability = "smoke";
      }

      fireControl(u, spec, order, o, alive, focus, threat);
      // integers only
      if (order.throttle !== undefined) order.throttle = Math.round(clamp(order.throttle, -FP, FP));
      if (order.steer !== undefined) order.steer = Math.round(clamp(order.steer, -FP, FP));
      orders.push(order);
    }

    const out = { units: orders };
    if (o.tick - lastSay > 400) {
      lastSay = o.tick;
      out.say = `centre ${centreState ? centreState.state : "?"} score ${myScore}-${theirScore}`.slice(0, 80);
    }
    return out;
  },
};
