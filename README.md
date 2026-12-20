# PortalTab (2-Window Edition) — Cross-Window Physics Handoff

Script Wars 2026 · Task 03 · Pure vanilla HTML, CSS and JavaScript. No libraries, no physics engine.

**Live demo:** https://mayurvs-codes.github.io/scriptwars-portaltab/  

**Screenshots** (two real browser windows, the right one 60 px lower; the ball is currently in the right window):

| Left window | Right window |
|---|---|
| ![Left window](docs/window-left.png) | ![Right window](docs/window-right.png) |

Tested with two real windows at different screen positions: a ball released at y=300 in the lower window entered the other window at exactly y=360, the same physical screen position.


## How to try it
1. Open the live URL in a browser window.
2. Open the **same URL in a second window** (not a tab: two windows, same browser profile).
3. Place the windows **side by side**, edges touching (or within ~60 px), for example one on the left half of your screen and one on the right half.
4. The shared edges glow cyan and each HUD shows `PORTAL → <window id>`. Drag the ball and release to flick it at the glowing edge. It crosses into the other window and keeps its speed and direction.
5. Close one window: within about 1.7 seconds the other window's edge turns back into a solid wall. If the windows are ever separated, press **Reset / Spawn ball**.

## Features
**Checkpoint 1 — physics and peer discovery**
- Ball on an HTML canvas with delta-time motion (`requestAnimationFrame`), bounces off the viewport walls, tiny air drag, click-and-flick launching.
- `BroadcastChannel('portaltab-sync')` discovery. HUD shows the window id, peer count, left and right edge state and where the ball is.

**Checkpoint 2 — portal handoff and heartbeat**
- When windows are side by side, the ball passes through the shared edge with its vertical position (corrected for window offsets), speed and angle intact. The ball leaves the first window when its centre reaches the shared edge and appears in the second window with the same speed and angle (it is never drawn in both at once).
- Active portal edges glow. Peers send their bounds every 500 ms (the heartbeat) and on every move or resize. A peer silent for 1.5 s is dropped, so the edge reverts to a wall.
- Lost-ball recovery: every heartbeat says whether that window holds the ball. If nobody has held it for 2 s (the holding window was closed or reloaded), the window with the lowest id spawns a new one.
- Extras: a portal is only open where the neighbour window actually has screen at that height (otherwise the ball bounces), left and right portals, a handoff acknowledgement so a ball is never lost to a window that just closed, and clean `bye` messages on close.

## Files
| File | Role |
|---|---|
| `core.js` | Pure logic: `viewportBounds`, `findNeighbors`, `mapY`, `stepBall`, `enterBall`, `createDedup`, `pruneStale`, `flickVelocity` |
| `app.js` | Canvas, BroadcastChannel messages, heartbeat, HUD, pointer flick |
| `test.js` | Node tests for `core.js`: `node test.js` |

## Messages
| type | fields |
|---|---|
| `hello` | `from`, `bounds` (sent when a window opens; others answer with `bounds`) |
| `bounds` | `from`, `bounds: {x, y, w, h}` in shared screen pixels (heartbeat) |
| `handoff` | `from`, `to`, `handoffId`, `side`, `overshoot`, `y`, `vx`, `vy`, `senderBounds` |
| `ack` | `from`, `to`, `handoffId` |
| `spawn` | `from` (everyone else drops their ball: there is one ball) |
| `bye` | `from` (window closing) |

## Answers to the questions

**Q1. What exact values are sent when the ball crosses over? If Window B is slightly lower than Window A, where do you adjust y?**  
`sendHandoff` in `app.js` posts:
`{ type: 'handoff', handoffId: <uuid>, to: <neighbour id>, side: 'right'|'left', overshoot, y, vx, vy, senderBounds: {x, y, w, h} }`.  
`side` is the wall the ball left through, `overshoot` is how many pixels its centre is past that wall, `y` is the ball's y in the **sender's** viewport, and `vx`, `vy` are copied unchanged, so speed and angle are identical on both sides.  
The y adjustment happens on the **receiver** in `enterBall` (`core.js`), which calls `mapY(y, sender, receiver)`:
`receiverY = (y + sender.y) - receiver.y`. Both `y` values are in shared screen coordinates, where a window's `y` is `window.screenY + (outerHeight - innerHeight)` (the browser chrome is added, so the top of the page, not the title bar, is the reference). If B is 40 px lower than A, `receiver.y` is 40 more, so the ball enters B 40 px higher in B's own viewport, which is the same physical spot on the screen. `canPass` in `app.js` also refuses the portal if that mapped y is outside B's height. Horizontally the ball enters at `overshoot` px inside B's near wall.

**Q2. Walk me through the exact frame where the ball hits the portal edge. How do you stop multiple handoff messages and duplicate balls?**  
In one `frame()` call, `stepBall` (`core.js`) moves the ball by `vx * dt`. If it is moving toward a wall, `canPass(side, y)` is true (a neighbour exists there and has screen at this y) and the ball's **centre** is now at or past the wall (`x >= view.w`), `stepBall` returns `{ ball: null, handoff: {...} }`. In that same frame `app.js` sets `ball = null` and calls `sendHandoff` once. From the next frame on there is no ball in this window, so nothing can trigger a second handoff.  
Duplicates on the receiving side are stopped by `createDedup`: every handoff carries a unique `handoffId`; `onHandoff` always replies with an `ack`, but only creates a ball if the id is new (ids are remembered for 10 s). Replaying the same message three times changes nothing (tested live). If the receiver never acknowledges (for example its window just closed), the sender restores the ball, bouncing it back, after 450 ms so it is never lost.

## Known limits
- Both windows must be in the same browser profile and origin (a BroadcastChannel requirement).
- Geometry uses `screenX/screenY` plus `outerHeight - innerHeight`. Browsers with unusual bottom toolbars or very different display scaling per monitor can be off by a few pixels. The 60 px edge tolerance absorbs window borders and shadows.
- If the acknowledgement is lost but the receiver did get the ball, the sender's 450 ms restore can create a second ball. Press Reset / Spawn ball to clear it.
- Background or occluded windows are throttled by the browser, which can slow the heartbeat. Keep both windows visible.

## Run locally
Serve the folder (a secure context is needed for `crypto.randomUUID`, `localhost` works): `python -m http.server 8000`, then open `http://localhost:8000` in two windows.
