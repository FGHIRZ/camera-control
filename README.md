# Camera Controls

Your body is the controller. A webcam-driven third-person sandbox in the browser: an avatar copies
your body (MediaPipe pose, hands and face tracking, all running locally in the tab), you move
through a large world by stepping around your room, and poses trigger powers.

**Play: https://fghirz.github.io/camera-control/** (Chrome or Edge, webcam needed). Open the page, click *Enable camera*, stand ~2.5 m back so your whole body is in frame,
and follow the calibration prompts.

| Do this | Get this |
|---|---|
| Step forward / back off your spot | walk / back up (further = run) |
| Step sideways | turn |
| Hop | jump |
| Both arms straight out in front, hands open | laser beams from both palms |
| Arms down and slightly out, palms to the floor | repulsor flight (hover ~3 m, fly around) |
| Finger gun | tracer bullets from your fingertip |
| Arms out low, palms up, fingers spread | ZA WARUDO: time stops |

## Multiplayer

In the **Multiplayer** card: *Create room* and send the invite link (*Copy invite link*), or type a
friend's room code and *Join*. Everyone in the room sees each other's avatars, names and powers.
Bullets and lasers hurt (HP bar; at zero you respawn), and ZA WARUDO stops time for everyone: the
others freeze until it ends.

There is no game server. Players connect directly to each other ([Trystero](https://github.com/dmotz/trystero)
over WebRTC; public Nostr relays only introduce them), so it works from GitHub Pages. Very strict
networks (some corporate / mobile) can block direct connections.

## Run it locally

```
python serve.py          # http://localhost:5173
```

Any static file server works for playing. `serve.py` adds what needs to write files: saving captured
poses (`poses/`) and test recordings (`research/recordings/`). On localhost the page also shows the
research options (local pose-server sources, open-body-tracker, recorders, depth probe); add `?dev`
to show them elsewhere.

## Publish on GitHub Pages

Settings → Pages → *Deploy from a branch* → `main`, `/ (root)`. The site is plain static files
(Three.js and MediaPipe load from CDNs); `.nojekyll` makes Pages serve them as they are.

## Add your own poses

*◎ Capture pose* (local server) → name it, describe what it should do → hold the pose for 2 s. It is
saved to `poses/<name>.json` and recognised live right away (a sparkle until an effect is coded).
Effects live in `poseEffects` in `src/main.js`; matching is in `src/posebook.js`.

## Layout

```
index.html, styles.css    the game page
src/                      game modules (tracking, body solver, avatar, locomotion, powers, effects)
poses/                    captured poses (+ index.json, kept up to date by serve.py)
serve.py                  local dev server
docs/                     technical documentation (architecture, tracking, gameplay, multiplayer, dev)
research/                 everything used to build and tune it: design log, benchmarks,
                          Python pose server, replay viewer (see research/README.md)
```
