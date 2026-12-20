// Run: node test.js
const assert = require('assert');
const P = require('./core.js');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, a + ' vs ' + b);
const noDrag = { drag: 0, restitution: 1 };

// ---- viewport bounds include browser chrome ----
const b = P.viewportBounds({ screenX: 100, screenY: 50, outerWidth: 816, outerHeight: 700, innerWidth: 800, innerHeight: 620 });
assert.deepStrictEqual(b, { x: 108, y: 130, w: 800, h: 620 });

// ---- neighbours: side by side, offset vertically, far away ----
const A = { x: 0, y: 100, w: 800, h: 600 };
const Bwin = { x: 805, y: 150, w: 800, h: 600 };       // 5px gap, 50px lower
const C = { x: 3000, y: 100, w: 800, h: 600 };          // far away
const D = { x: 805, y: 900, w: 800, h: 600 };           // right edge ok but no vertical overlap
let n = P.findNeighbors(A, [{ id: 'b', bounds: Bwin }, { id: 'c', bounds: C }, { id: 'd', bounds: D }]);
assert.strictEqual(n.right.id, 'b');
assert.strictEqual(n.left, null);
n = P.findNeighbors(Bwin, [{ id: 'a', bounds: A }]);
assert.strictEqual(n.left.id, 'a');
assert.strictEqual(n.right, null);
assert.strictEqual(P.findNeighbors(A, []).right, null);

// ---- y mapping when B sits 50px LOWER than A: same screen point ----
assert.strictEqual(P.mapY(300, A, Bwin), 250); // A-local 300 is B-local 250
assert.strictEqual(P.mapY(300, Bwin, A), 350);

// ---- physics: wall bounces ----
const view = { w: 800, h: 600 };
let r = P.stepBall({ x: 400, y: 590, vx: 0, vy: 100, r: 20 }, 0.1, view, noDrag);
assert.strictEqual(r.handoff, null);
assert.ok(r.ball.vy < 0 && r.ball.y + 20 <= 600, 'bounced off bottom');
r = P.stepBall({ x: 790, y: 300, vx: 200, vy: 0, r: 20 }, 0.1, view, noDrag);
assert.ok(r.ball.vx < 0 && r.ball.x + 20 <= 800, 'solid right wall bounces');
r = P.stepBall({ x: 10, y: 300, vx: -200, vy: 0, r: 20 }, 0.1, view, noDrag);
assert.ok(r.ball.vx > 0, 'solid left wall bounces');

// ---- physics: portal handoff keeps y, vx, vy ----
const open = { canPass: (side) => side === 'right', drag: 0, restitution: 1 };
r = P.stepBall({ x: 795, y: 250, vx: 300, vy: -120, r: 20 }, 0.1, view, open); // x -> 825
assert.strictEqual(r.ball, null);
assert.strictEqual(r.handoff.side, 'right');
near(r.handoff.overshoot, 25);
near(r.handoff.y, 238);
assert.strictEqual(r.handoff.vx, 300);
assert.strictEqual(r.handoff.vy, -120);

// the ball is NOT handed off until its CENTRE crosses the edge (half visible in each window)
r = P.stepBall({ x: 780, y: 250, vx: 100, vy: 0, r: 20 }, 0.1, view, open); // x -> 790
assert.strictEqual(r.handoff, null);
assert.ok(r.ball);

// portal closed for this height -> bounce instead (peer window does not cover that y)
const partial = { canPass: (side, y) => y < 200, drag: 0, restitution: 1 };
r = P.stepBall({ x: 795, y: 400, vx: 300, vy: 0, r: 20 }, 0.1, view, partial);
assert.strictEqual(r.handoff, null);
assert.ok(r.ball.vx < 0);

// left portal
const openLeft = { canPass: (side) => side === 'left', drag: 0, restitution: 1 };
r = P.stepBall({ x: 5, y: 300, vx: -200, vy: 50, r: 20 }, 0.1, view, openLeft);
assert.strictEqual(r.handoff.side, 'left');
near(r.handoff.overshoot, 15);

// a handoff is produced ONCE: the sender's ball is gone, so nothing can fire again
let ball = { x: 795, y: 250, vx: 300, vy: 0, r: 20 };
let sent = 0;
for (let i = 0; i < 60; i++) {
  if (!ball) break;
  const res = P.stepBall(ball, 1 / 60, view, open);
  if (res.handoff) sent++;
  ball = res.ball;
}
assert.strictEqual(sent, 1);

// ---- entering the neighbour: y re-based, velocity untouched ----
const out = P.stepBall({ x: 795, y: 300, vx: 420, vy: -90, r: 20 }, 0.1, view, open).handoff;
const entered = P.enterBall(out, A, Bwin, 20);
near(entered.y, P.mapY(out.y, A, Bwin)); // B is 50px lower, so B-local y is 50 less than A-local y
assert.strictEqual(entered.vx, 420);
near(entered.vy, out.vy);
near(entered.x, out.overshoot);
const back = P.enterBall({ side: 'left', overshoot: 15, y: 300, vx: -200, vy: 0 }, Bwin, A, 20);
near(back.x, 800 - 15); // enters A through its RIGHT edge
// clamp keeps the ball inside the receiver when windows are offset a lot
assert.ok(P.enterBall({ side: 'right', overshoot: 1, y: 5, vx: 1, vy: 0 }, A, { x: 805, y: 90, w: 800, h: 600 }, 20).y >= 20);

// ---- dedup: a repeated handoff message cannot spawn a second ball ----
const dd = P.createDedup(5000);
assert.strictEqual(dd.isNew('h1', 0), true);
assert.strictEqual(dd.isNew('h1', 100), false);
assert.strictEqual(dd.isNew('h2', 100), true);
assert.strictEqual(dd.isNew('h1', 6000), true, 'ids expire after the TTL');
assert.strictEqual(dd.size(), 1, 'expired ids are pruned, only the re-added h1 remains');

// ---- heartbeat pruning ----
const peers = new Map([['a', { lastSeen: 1000 }], ['b', { lastSeen: 2600 }]]);
const alive = P.pruneStale(peers, 3000, 1800);
assert.deepStrictEqual([...alive.keys()], ['b']);
assert.strictEqual(peers.size, 2, 'input map not mutated');

// ---- flick ----
const v = P.flickVelocity([{ x: 0, y: 0, t: 0 }, { x: 50, y: -25, t: 100 }]);
near(v.vx, 500); near(v.vy, -250);
assert.deepStrictEqual(P.flickVelocity([{ x: 0, y: 0, t: 0 }]), { vx: 0, vy: 0 });
assert.ok(Math.hypot(P.flickVelocity([{ x: 0, y: 0, t: 0 }, { x: 99999, y: 0, t: 1 }]).vx, 0) <= 3200 + 1e-6, 'capped');

console.log('portal-tab core: all tests passed');
