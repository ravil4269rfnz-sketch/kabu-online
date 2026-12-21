# KABU Online Server

This folder contains the Cloudflare Worker and Durable Object WebSocket relay.

## Current scope

- `/` returns a plain-text health response.
- `/room/{roomId}` upgrades a WebSocket connection and routes it to a Durable Object.
- Room IDs must contain 3–32 letters, digits, underscores, or hyphens.
- Supported message types are `chat`, `game_action`, `ready`, `start_game`, and `leave_room`.
- A newly connected player receives a `room_state` snapshot containing the current player IDs.
- Join, leave, and supported chat/game messages are relayed to the other connected sockets in the same room.
- Diagnostic logs avoid writing raw player IDs or message contents.

**Important:** this Worker is a WebSocket room relay, not a complete authoritative KABU game engine. Game rules, turn validation, scoring, persistence, and reconnect recovery are not implemented here.

## Verify locally

Install Node.js and dependencies, then run:

```sh
npm install
npm run verify
```

## Local development

```sh
npm run dev
```

## Deployment

Deployment is intentionally not automatic. Only run the following after reviewing the branch and explicitly deciding to deploy:

```sh
npm run deploy
```

The deploy script runs verification first. This repository branch does not itself deploy anything to Cloudflare.
