# Multiplayer (`src/multiplayer.js`)

Measured details and the test log: APPROACH.md, "Multiplayer".

## No server

Players in the same room connect directly to each other over WebRTC through
[Trystero](https://github.com/dmotz/trystero) (`trystero@0.26.0`, loaded from the CDN only when you
join). Trystero's default strategy uses public Nostr relays only to introduce peers; after that,
traffic is peer to peer in a full mesh. This is why it works from GitHub Pages. There is no TURN
server, so very strict networks (some corporate or mobile ones) can fail to connect (listed in
`PROGRESS.md`, "Next steps").

- `appId`: `fghirz-camera-control-v1`; Trystero room id: `room-<CODE>`.
- Codes: 5 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` (no 0/O, 1/I), `newRoomCode()`;
  `cleanCode()` normalises what people type (uppercase, alphanumeric, max 8).
- Invite link: the page URL with `?room=CODE`; opening it joins straight away. The name is kept in
  `localStorage` (`cc.name`).
- Two actions: `st` (state) and `ev` (events).

## Authority model

Each player is the authority over themselves. Nobody simulates anyone else; a player only reports
what they did and lowers their own HP when told they were hit.

### State, 15 times a second, to everyone

```js
{ n: name, p: [x, y, z] (cm), h: heading (×1000), s: hero.snapshot(), f: flags, hp }
```

- `snapshot()` = every joint quaternion of the avatar as int16 (×32767) in build order, plus the
  hips position in mm. Every avatar copy has the same joints in the same order, so it drives a remote
  copy joint for joint, fingers included. About 750 bytes per message, ~11 KB/s per peer.
- `flags`: bit 0 = laser on, bit 1 = flying. Remote lasers and thrusters are drawn from the remote
  avatar's own palms.
- Remote avatars glide toward their latest state (`follow` 14/s) instead of stepping at 15 Hz, are
  tinted with a colour hashed from their peer id, and carry a name tag sprite. A new peer appears in
  place on its first state; `onPeerJoin` makes us send our state right away.

### Events

| Event | Sent to | Meaning |
|---|---|---|
| `shot {from, dir}` | everyone | draw this bullet. Only the shooter checks it for hits |
| `hit {dmg, kind}` | the victim | lower your hp (bullet 0.12; laser 0.5/s sent in 0.2 s chunks) |
| `ko {victim, by}` | everyone | announce a knock-out; the victim respawns on a 4 m ring around the fire with full hp |
| `warudo {on}` | everyone | time stop starts / ends |

### Hits

- Body = vertical capsule, radius 0.38 m, from 0.05 to 1.9 m above the player's feet (`inBody`).
- Bullets are swept in 6 sub-steps per frame (they move about 1 m per frame).
- Lasers march along the beam every 0.25 m up to 60 m, stopping at the ground.
- The victim's `onHit` callback in `main.js` applies damage, screen shake and the knock-out.

### Shared time stop

When a player starts ZA WARUDO they send `warudo on`; everyone else runs the same effect centred on
that player (`mp.positionOf(owner)`), and while it is frozen their actions, powers, pose book and
avatar update are skipped (`frozenByOther` in `main.js`). The stopper sends `warudo off` when their
own time stop enters its resume phase; a stopper who leaves also releases it.

## Tuning

`MP_TUNING`: `bulletDamage`, `laserDps`, `laserSend`, `hitRadius`, `hitTop`, `follow`. `SEND_HZ`
is 15. CLAUDE.md asks to keep messages small: add fields to the state only if they are needed at
15 Hz, and prefer an event for anything that happens once.

## Testing

Two tabs on localhost in the same room is enough (keyboard-only works). `window.__cc.mp` exposes the
`Multiplayer` instance (`peers`, `list()`, `state`).
