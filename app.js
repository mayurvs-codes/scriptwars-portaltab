(function () {
  'use strict';

  var P = PortalCore;
  var CHANNEL_NAME = 'portaltab-sync';
  var RADIUS = 22;
  var HEARTBEAT_MS = 500;       // bounds broadcast; doubles as the heartbeat
  var PEER_TIMEOUT_MS = 1500;   // no message for this long = peer is gone (inside the 1-2 s requirement)
  var PRUNE_EVERY_MS = 200;     // worst case reaction = timeout + prune interval = 1.7 s
  var ACK_WAIT_MS = 450;        // sender restores the ball if the receiver never confirms
  var SEEN_TTL_MS = 10000;
  var MAX_DT = 0.05;
  var FLICK_STALE_MS = 80;      // a pointer that has not moved for this long is "holding still"
  var NO_BALL_GRACE_MS = 2000;  // nobody has the ball for this long = it was lost, so re-spawn

  var $ = function (id) { return document.getElementById(id); };
  var canvas = $('stage');
  var ctx = canvas.getContext('2d');

  function makeId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  var myId = makeId();
  var shortId = myId.slice(0, 4).toUpperCase();
  $('hud-id').textContent = shortId;

  // ---------- state ----------
  var channel = null;
  var peers = new Map();         // peerId -> { bounds, lastSeen }
  var ball = null;               // the ONE ball, if it is currently in this window
  var held = false;              // user is dragging the ball
  var samples = [];              // recent pointer samples for the flick
  var pending = null;            // { id, restore, timer } handoff sent but not yet acknowledged
  var dedup = P.createDedup(SEEN_TTL_MS);
  var lastBoundsKey = '';
  var lastBoundsSent = 0;
  var edges = { left: null, right: null };

  var noBallSince = performance.now(); // when we last saw NO window (including this one) holding the ball
  var started = false;

  /** Open (or re-open after a bfcache restore) the channel and attach the message handler. */
  function openChannel() {
    if (channel) return;
    try {
      channel = new BroadcastChannel(CHANNEL_NAME);
      channel.onmessage = handleMessage;
    } catch (err) {
      channel = null;
      $('hud-peers').textContent = 'BroadcastChannel unsupported';
    }
  }

  function send(msg) {
    if (!channel) return;
    channel.postMessage(Object.assign({ from: myId, ts: Date.now() }, msg));
  }

  function myBounds() { return P.viewportBounds(window); }

  function validBounds(b) {
    return b && ['x', 'y', 'w', 'h'].every(function (k) { return typeof b[k] === 'number' && isFinite(b[k]); });
  }
  function finite() {
    for (var i = 0; i < arguments.length; i++) if (typeof arguments[i] !== 'number' || !isFinite(arguments[i])) return false;
    return true;
  }

  function broadcastBounds() {
    var b = myBounds();
    lastBoundsKey = [b.x, b.y, b.w, b.h].join(',');
    lastBoundsSent = performance.now();
    // hasBall lets every window know whether the one ball exists, so a lost ball can be re-spawned
    send({ type: 'bounds', bounds: b, hasBall: !!ball || !!pending });
  }

  function rememberPeer(m) {
    if (!validBounds(m.bounds)) return;
    peers.set(m.from, { bounds: m.bounds, lastSeen: performance.now(), hasBall: m.hasBall === true });
  }

  // ---------- messaging ----------
  function handleMessage(event) {
      var m = event.data;
      if (!m || typeof m !== 'object' || typeof m.type !== 'string' || typeof m.from !== 'string' || m.from === myId) return;
      switch (m.type) {
        case 'hello':
          rememberPeer(m);
          broadcastBounds(); // tell the newcomer where we are
          break;
        case 'bounds':
          rememberPeer(m);
          break;
        case 'bye':
          peers.delete(m.from);
          break;
        case 'handoff':
          onHandoff(m);
          break;
        case 'ack':
          if (pending && pending.id === m.handoffId) { clearTimeout(pending.timer); pending = null; }
          break;
        case 'spawn':
          // somebody made a fresh ball, so drop ours: there is only ever one ball
          dropBall();
          clearPending();
          break;
        default:
          break;
      }
  }

  function dropBall() {
    ball = null;
    if (held) { held = false; canvas.classList.remove('held'); samples = []; }
  }

  function clearPending() {
    if (pending) { clearTimeout(pending.timer); pending = null; }
  }

  function onHandoff(m) {
    if (m.to !== myId) return;
    if (typeof m.handoffId !== 'string' || (m.side !== 'left' && m.side !== 'right')) return;
    if (!finite(m.overshoot, m.y, m.vx, m.vy) || !validBounds(m.senderBounds)) return;

    send({ type: 'ack', to: m.from, handoffId: m.handoffId }); // always confirm, even a repeat
    if (!dedup.isNew(m.handoffId, performance.now())) return;  // repeated message: never a second ball

    ball = P.enterBall(
      { side: m.side, overshoot: m.overshoot, y: m.y, vx: m.vx, vy: m.vy },
      m.senderBounds,
      myBounds(),
      RADIUS
    );
    held = false;
    canvas.classList.remove('held');
    broadcastBounds(); // announce right away that this window now holds the ball
  }

  function sendHandoff(handoff, neighbor) {
    var handoffId = makeId();
    send({
      type: 'handoff',
      handoffId: handoffId,
      to: neighbor.id,
      side: handoff.side,
      overshoot: handoff.overshoot,
      y: handoff.y,
      vx: handoff.vx,
      vy: handoff.vy,
      senderBounds: myBounds()
    });
    // If the neighbour vanishes before confirming, the ball bounces back instead of being lost.
    pending = {
      id: handoffId,
      timer: setTimeout(function () {
        if (!pending || pending.id !== handoffId) return;
        pending = null;
        var v = myBounds();
        ball = {
          x: handoff.side === 'right' ? v.w - RADIUS : RADIUS,
          y: handoff.y,
          vx: -handoff.vx,
          vy: handoff.vy,
          r: RADIUS
        };
      }, ACK_WAIT_MS)
    };
  }

  // ---------- spawn / reset ----------
  function spawn() {
    var angle = Math.random() * Math.PI * 2;
    var speed = 420 + Math.random() * 280;
    ball = { x: window.innerWidth / 2, y: window.innerHeight * 0.65, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, r: RADIUS };
    held = false;
    canvas.classList.remove('held');
    clearPending();
    send({ type: 'spawn' });
    broadcastBounds();
  }
  $('spawn').addEventListener('click', spawn);

  // ---------- pointer: grab and flick ----------
  function pointerPos(e) { return { x: e.clientX, y: e.clientY }; }

  canvas.addEventListener('pointerdown', function (e) {
    if (!ball || e.button !== 0) return;
    var p = pointerPos(e);
    if (Math.hypot(p.x - ball.x, p.y - ball.y) > ball.r + 28) return;
    held = true;
    samples = [{ x: p.x, y: p.y, t: performance.now() }];
    ball.vx = 0; ball.vy = 0;
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('held');
  });
  canvas.addEventListener('pointermove', function (e) {
    if (!held || !ball) return;
    var p = pointerPos(e);
    var now = performance.now();
    ball.x = Math.min(Math.max(p.x, ball.r), window.innerWidth - ball.r);
    ball.y = Math.min(Math.max(p.y, ball.r), window.innerHeight - ball.r);
    samples.push({ x: p.x, y: p.y, t: now });
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
  });
  function release() {
    if (!held) return;
    held = false;
    canvas.classList.remove('held');
    if (ball) {
      // Holding still before letting go must not fling the ball with the old motion.
      var newest = samples.length ? samples[samples.length - 1].t : 0;
      var fresh = performance.now() - newest <= FLICK_STALE_MS;
      var v = fresh ? P.flickVelocity(samples) : { vx: 0, vy: 0 };
      ball.vx = v.vx; ball.vy = v.vy;
    }
    samples = [];
  }
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // ---------- canvas ----------
  function resizeCanvas() {
    var dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', function () {
    resizeCanvas();
    if (ball) { // keep the ball inside a window that just got smaller
      ball.x = Math.min(Math.max(ball.x, ball.r), Math.max(ball.r, window.innerWidth - ball.r));
      ball.y = Math.min(Math.max(ball.y, ball.r), Math.max(ball.r, window.innerHeight - ball.r));
    }
    broadcastBounds();
  });
  resizeCanvas();

  function draw() {
    var w = window.innerWidth, h = window.innerHeight;
    ctx.clearRect(0, 0, w, h);
    if (!ball) return;
    var glow = ctx.createRadialGradient(ball.x, ball.y, 2, ball.x, ball.y, ball.r * 2.6);
    glow.addColorStop(0, 'rgba(0,229,255,.55)');
    glow.addColorStop(1, 'rgba(0,229,255,0)');
    ctx.fillStyle = glow;
    ctx.beginPath(); ctx.arc(ball.x, ball.y, ball.r * 2.6, 0, Math.PI * 2); ctx.fill();

    var body = ctx.createRadialGradient(ball.x - 6, ball.y - 6, 2, ball.x, ball.y, ball.r);
    body.addColorStop(0, '#e9fbff');
    body.addColorStop(1, '#00b8d4');
    ctx.fillStyle = body;
    ctx.beginPath(); ctx.arc(ball.x, ball.y, ball.r, 0, Math.PI * 2); ctx.fill();

    // heading marker so the travel angle is visible on both sides of a handoff
    var speed = Math.hypot(ball.vx, ball.vy);
    if (speed > 5) {
      var ux = ball.vx / speed, uy = ball.vy / speed;
      ctx.strokeStyle = '#05202a';
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(ball.x + ux * 4, ball.y + uy * 4);
      ctx.lineTo(ball.x + ux * (ball.r - 3), ball.y + uy * (ball.r - 3));
      ctx.stroke();
    }
  }

  // ---------- main loop ----------
  var lastFrame = performance.now();

  function frame(now) {
    var dt = Math.min((now - lastFrame) / 1000, MAX_DT);
    lastFrame = now;

    var me = myBounds();
    var peerList = [];
    peers.forEach(function (p, pid) { peerList.push({ id: pid, bounds: p.bounds }); });
    edges = P.findNeighbors(me, peerList);

    // window moved or resized: tell the others (throttled)
    var key = [me.x, me.y, me.w, me.h].join(',');
    if (key !== lastBoundsKey && now - lastBoundsSent > 50) broadcastBounds();

    if (ball && !held && dt > 0) {
      var result = P.stepBall(ball, dt, { w: me.w, h: me.h }, {
        canPass: function (side, y) {
          var n = edges[side];
          if (!n) return false;
          var py = P.mapY(y, me, n.bounds);
          return py >= 0 && py <= n.bounds.h; // only open where the neighbour actually has screen
        }
      });
      if (result.handoff) {
        // the ball leaves THIS window in this very frame; `ball` becomes null so it cannot hand off again
        var neighbor = edges[result.handoff.side];
        ball = null;
        sendHandoff(result.handoff, neighbor);
      } else {
        ball = result.ball;
      }
    }

    draw();
    requestAnimationFrame(frame);
  }

  // ---------- heartbeat, pruning, HUD ----------
  setInterval(broadcastBounds, HEARTBEAT_MS);
  setInterval(function () {
    var before = peers.size;
    peers = P.pruneStale(peers, performance.now(), PEER_TIMEOUT_MS);
    if (peers.size !== before) renderHud();
  }, PRUNE_EVERY_MS);

  function setText(id, text, cls) {
    var node = $(id);
    if (node.textContent !== text) node.textContent = text;
    node.className = cls || '';
  }
  function renderHud() {
    var count = peers.size;
    setText('hud-peers', count ? 'connected · ' + count : 'searching…', count ? 'ok' : '');
    setText('hud-left', edges.left ? 'PORTAL → ' + edges.left.id.slice(0, 4).toUpperCase() : 'wall', edges.left ? 'open' : '');
    setText('hud-right', edges.right ? 'PORTAL → ' + edges.right.id.slice(0, 4).toUpperCase() : 'wall', edges.right ? 'open' : '');
    var state = ball ? 'here (' + Math.round(ball.x) + ', ' + Math.round(ball.y) + ')' : (pending ? 'in transit…' : 'in another window');
    setText('hud-ball', state);
    $('edge-left').classList.toggle('open', !!edges.left);
    $('edge-right').classList.toggle('open', !!edges.right);
    var hint = count
      ? (edges.left || edges.right ? 'Portal open. Flick the ball at the glowing edge.' : 'Peer found, but the windows are not side by side yet.')
      : 'Open this page in a second window and place the windows side by side.';
    if ($('hud-hint').textContent !== hint) $('hud-hint').textContent = hint;
  }
  setInterval(renderHud, 100);

  // ---------- lost-ball watchdog ----------
  // The ball can vanish with the window that held it (closed, reloaded, crashed). If no window,
  // this one included, reports holding it for NO_BALL_GRACE_MS, exactly one window re-spawns it:
  // the one with the lowest id, so two windows never both create a ball.
  setInterval(function () {
    var now = performance.now();
    var someoneHasIt = !!ball || !!pending;
    var lowestId = true;
    peers.forEach(function (p, pid) {
      if (p.hasBall) someoneHasIt = true;
      if (pid < myId) lowestId = false;
    });
    if (someoneHasIt) { noBallSince = now; return; }
    if (now - noBallSince >= NO_BALL_GRACE_MS && lowestId) { spawn(); noBallSince = now; }
  }, HEARTBEAT_MS);

  // ---------- lifecycle ----------
  window.addEventListener('beforeunload', function () { send({ type: 'bye' }); });
  window.addEventListener('pagehide', function () {
    send({ type: 'bye' });
    if (channel) { channel.close(); channel = null; }
  });
  // Back/forward cache restore: the page comes back alive but with a closed channel and no peers.
  window.addEventListener('pageshow', function (e) {
    if (!e.persisted) return;
    peers = new Map();
    pending = null;
    noBallSince = performance.now();
    openChannel();
    send({ type: 'hello', bounds: myBounds() });
  });

  // ---------- start ----------
  if (!started) {
    started = true;
    openChannel();
    send({ type: 'hello', bounds: myBounds() });
    // A lone window makes the first ball. If a peer answers the hello it already has one.
    setTimeout(function () { if (!ball && !pending && peers.size === 0) spawn(); }, 700);
    renderHud();
    requestAnimationFrame(frame);
  }
})();
