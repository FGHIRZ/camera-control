# Camera Controls: technical documentation

This folder explains how the game works, module by module, for anyone (person or Claude session)
who needs to change it. It describes the code as of 2026-12-01.

- The player-facing intro is the root [`README.md`](../README.md).
- The rules for working on the repository are in [`CLAUDE.md`](../CLAUDE.md) and
  [`PROGRESS.md`](../PROGRESS.md).
- The *why* behind every tuning value (measurements, benchmarks, rejected ideas) is in
  [`research/APPROACH.md`](../research/APPROACH.md). These pages link to its sections instead of
  repeating them.

## Pages

| Page | What it covers |
|---|---|
| [architecture.md](architecture.md) | The big picture: data flow from webcam to screen, module map, coordinate systems, the pose object, the frame loop in `main.js` |
| [tracking.md](tracking.md) | Body sources (MediaPipe in Web Workers, open-body-tracker, local server), room position, hands, head, body solver, guided calibration |
| [gameplay.md](gameplay.md) | Avatar modes, Play-mode locomotion ("the room is the joystick"), the older gesture layer, powers (laser), the pose book and pose effects (flight, finger gun, time stop), avatar, world, effects, HUD |
| [multiplayer.md](multiplayer.md) | Serverless rooms over WebRTC (Trystero): messages, authority model, hits, shared time stop |
| [diagrams.md](diagrams.md) | Mermaid graphs: system context, module dependencies, per-frame data flow, sequence diagrams (startup, a camera frame, hands, pose capture, powers, multiplayer, time stop), state machines, research loop |
| [development.md](development.md) | Running locally, dev mode, URL switches, the `window.__cc` console handle, recording sessions, research benchmarks and the Python pose server, adding a pose or effect, deployment |

## The project in one paragraph

A browser game with no build step and no backend. The webcam feed goes through MediaPipe models
running in Web Workers (body pose, both hands, face). A body solver turns the noisy joints into a
stable skeleton that an articulated avatar copies in a Three.js night forest. You move through the
world by stepping off your spot in the room (forward = walk, sideways = turn, hop = jump), and
holding certain poses triggers powers: laser beams, repulsor flight, finger-gun bullets and a
"ZA WARUDO" time stop. Players can meet in peer-to-peer rooms where bullets and lasers deal damage.
It is published on GitHub Pages straight from `main`: https://fghirz.github.io/camera-control/.

## Origin and long-term goal

The project started as "play Skyrim by moving in front of a webcam" (APPROACH.md, "The pipeline",
sections 1 to 4). The web sandbox was meant to tune the gesture layer before building a bridge to a
virtual gamepad (ViGEm). The sandbox has since grown into a game of its own; the Skyrim bridge is
still listed as "not started" in `PROGRESS.md`. Some names in the code (the "action bus", SNEAK /
SHOUT / CAST pills, `KeyboardInput` with gamepad support) come from that first goal.
