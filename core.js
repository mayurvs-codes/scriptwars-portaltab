/* PortalTab core: ball physics, neighbour detection and coordinate mapping. No DOM. */
(function (root) {
  'use strict';

  var DEFAULTS = { restitution: 0.98, drag: 0.04, maxSpeed: 3200 };
  /** How far apart (px) two window edges can be and still count as "side by side". */
  var EDGE_GAP_TOLERANCE = 60;
  /** Windows must share at least this much vertical range to be neighbours. */
  var MIN_V_OVERLAP = 40;

  function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

  /**
   * Viewport rectangle in SHARED SCREEN coordinates.
   * screenX/screenY describe the outer window, so add the browser chrome:
   *   top chrome   = outerHeight - innerHeight  (tabs, address bar; bottom chrome assumed ~0)
   *   side borders = (outerWidth - innerWidth) / 2
   */
  function viewportBounds(win) {
    return {
      x: win.screenX + (win.outerWidth - win.innerWidth) / 2,
      y: win.screenY + (win.outerHeight - win.innerHeight),
      w: win.innerWidth,
      h: win.innerHeight
    };
  }

  function vOverlap(a, b) {
    return Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  }

  /**
   * Which peers sit directly left / right of `self`? Each peer is { id, bounds }.
   * Picks the one with the most vertical overlap on each side.
   */
  function findNeighbors(self, peers) {
    var best = { left: null, right: null };
    var bestOverlap = { left: -Infinity, right: -Infinity };
    peers.forEach(function (p) {
      var b = p.bounds;
      var overlap = vOverlap(self, b);
      if (overlap < MIN_V_OVERLAP) return;
      if (Math.abs((self.x + self.w) - b.x) <= EDGE_GAP_TOLERANCE && overlap > bestOverlap.right) {
        best.right = p; bestOverlap.right = overlap;
      }
      if (Math.abs((b.x + b.w) - self.x) <= EDGE_GAP_TOLERANCE && overlap > bestOverlap.left) {
        best.left = p; bestOverlap.left = overlap;
      }
    });
    return best;
  }

  /** A y in my viewport -> the matching y in the peer's viewport (same point on the physical screen). */
  function mapY(y, self, peer) {
    return (y + self.y) - peer.y;
  }

  /**
   * Advance a ball by dt seconds inside a w x h viewport.
   * opts.canPass(side, y) says whether the wall on that side is currently an open portal at height y.
   * Returns { ball, handoff }. When handoff is not null the ball has LEFT this window (ball is null).
   * A handoff is produced exactly once, because the ball no longer exists afterwards.
   */
  function stepBall(ball, dt, view, opts) {
    var o = Object.assign({}, DEFAULTS, opts || {});
    var canPass = o.canPass || function () { return false; };
    var r = ball.r;
    var x = ball.x + ball.vx * dt;
    var y = ball.y + ball.vy * dt;
    var vx = ball.vx, vy = ball.vy;

    var f = Math.exp(-o.drag * dt);
    vx *= f; vy *= f;

    if (y - r < 0) { y = r; vy = Math.abs(vy) * o.restitution; }
    else if (y + r > view.h) { y = view.h - r; vy = -Math.abs(vy) * o.restitution; }

    // right wall
    if (vx > 0) {
      if (canPass('right', y)) {
        if (x >= view.w) return { ball: null, handoff: { side: 'right', overshoot: x - view.w, y: y, vx: vx, vy: vy } };
      } else if (x + r > view.w) { x = view.w - r; vx = -Math.abs(vx) * o.restitution; }
    }
    // left wall
    if (vx < 0) {
      if (canPass('left', y)) {
        if (x <= 0) return { ball: null, handoff: { side: 'left', overshoot: -x, y: y, vx: vx, vy: vy } };
      } else if (x - r < 0) { x = r; vx = Math.abs(vx) * o.restitution; }
    }

    // A resting ball (vx === 0) skips both wall checks above, so a window that shrank under it
    // would leave it outside the viewport. Always pull it back inside.
    if (vx === 0) x = clamp(x, r, Math.max(r, view.w - r));

    var speed = Math.hypot(vx, vy);
    if (speed > o.maxSpeed) { vx *= o.maxSpeed / speed; vy *= o.maxSpeed / speed; }
    return { ball: { x: x, y: y, vx: vx, vy: vy, r: r }, handoff: null };
  }

  /**
   * Turn a handoff leaving the sender into a ball entering the receiver.
   * `side` is the side the ball LEFT the sender through; it enters the receiver on the opposite side.
   * Velocity (speed and angle) is copied untouched; only y is re-based onto the receiver's top edge.
   */
  function enterBall(handoff, sender, receiver, radius) {
    var y = mapY(handoff.y, sender, receiver);
    var over = clamp(handoff.overshoot, 0, receiver.w / 2); // a hostile or buggy message cannot place the ball off-screen
    var x = handoff.side === 'right' ? over : receiver.w - over;
    var speed = Math.hypot(handoff.vx, handoff.vy);
    var k = speed > DEFAULTS.maxSpeed ? DEFAULTS.maxSpeed / speed : 1;
    return { x: x, y: clamp(y, radius, receiver.h - radius), vx: handoff.vx * k, vy: handoff.vy * k, r: radius };
  }

  /** Remembers recent message ids so a repeated handoff can never spawn a second ball. */
  function createDedup(ttlMs) {
    var seen = new Map();
    return {
      /** true the first time an id is seen, false for every repeat within the TTL */
      isNew: function (id, now) {
        seen.forEach(function (t, k) { if (now - t > ttlMs) seen.delete(k); });
        if (seen.has(id)) return false;
        seen.set(id, now);
        return true;
      },
      size: function () { return seen.size; }
    };
  }

  /** Drop peers not heard from within timeoutMs. Returns the survivors (new Map). */
  function pruneStale(peers, now, timeoutMs) {
    var kept = new Map();
    peers.forEach(function (p, id) { if (now - p.lastSeen <= timeoutMs) kept.set(id, p); });
    return kept;
  }

  /** Velocity from the last pointer samples [{x, y, t(ms)}]. */
  function flickVelocity(samples, maxSpeed) {
    if (samples.length < 2) return { vx: 0, vy: 0 };
    var a = samples[0], b = samples[samples.length - 1];
    var dt = (b.t - a.t) / 1000;
    if (dt <= 0) return { vx: 0, vy: 0 };
    var vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
    var s = Math.hypot(vx, vy), cap = maxSpeed || DEFAULTS.maxSpeed;
    if (s > cap) { vx *= cap / s; vy *= cap / s; }
    return { vx: vx, vy: vy };
  }

  var api = {
    DEFAULTS: DEFAULTS, EDGE_GAP_TOLERANCE: EDGE_GAP_TOLERANCE,
    viewportBounds: viewportBounds, findNeighbors: findNeighbors, mapY: mapY, stepBall: stepBall,
    enterBall: enterBall, createDedup: createDedup, pruneStale: pruneStale, flickVelocity: flickVelocity
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PortalCore = api;
})(typeof self !== 'undefined' ? self : this);
