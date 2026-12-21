const MAX_MESSAGE_BYTES = 16 * 1024;

function playerTag(playerId) {
  if (!playerId) return "unknown";
  let hash = 2166136261;
  for (let i = 0; i < playerId.length; i++) {
    hash ^= playerId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function roomPlayers(sockets) {
  return sockets
    .map(socket => socket.deserializeAttachment()?.playerId)
    .filter(playerId => typeof playerId === "string");
}

function safeError(error) {
  return error instanceof Error ? error.name : "UnknownError";
}

function log(event, details = {}) {
  console.log("KABU", JSON.stringify({ event, ...details }));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response("KABU Online Server is running");
    }

    if (url.pathname.startsWith("/room/")) {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "WebSocket connection required" }, 426);
      }

      const roomId = url.pathname.slice("/room/".length);
      if (!/^[a-zA-Z0-9_-]{3,32}$/.test(roomId)) {
        return json({ error: "Invalid room ID" }, 400);
      }

      if (!env.KABU_ROOM) {
        log("binding_missing", { binding: "KABU_ROOM" });
        return json({ error: "Room service is not configured" }, 503);
      }

      try {
        const id = env.KABU_ROOM.idFromName(roomId);
        const room = env.KABU_ROOM.get(id);
        return await room.fetch(request);
      } catch (error) {
        log("room_route_error", { error: safeError(error) });
        return json({ error: "Room connection failed" }, 500);
      }
    }

    return new Response("Not found", { status: 404 });
  }
};

export class KabuRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const playerId = crypto.randomUUID();

    this.state.acceptWebSocket(server);
    server.serializeAttachment({ playerId });

    server.send(JSON.stringify({ type: "connected", playerId }));
    server.send(JSON.stringify({
      type: "room_state",
      players: roomPlayers(this.state.getWebSockets())
    }));
    this.broadcast({ type: "player_joined", playerId }, server);

    log("connected", {
      player: playerTag(playerId),
      roomSockets: this.state.getWebSockets().length
    });

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    let raw;
    try {
      raw = typeof message === "string"
        ? message
        : new TextDecoder().decode(message);
    } catch (error) {
      log("message_decode_error", { error: safeError(error) });
      socket.send(JSON.stringify({ type: "error", message: "Invalid message" }));
      return;
    }

    const byteLength = new TextEncoder().encode(raw).length;
    if (byteLength > MAX_MESSAGE_BYTES) {
      log("message_rejected", { reason: "too_large", bytes: byteLength });
      socket.send(JSON.stringify({ type: "error", message: "Message too large" }));
      return;
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      log("message_rejected", { reason: "invalid_json", bytes: byteLength });
      socket.send(JSON.stringify({ type: "error", message: "Invalid message" }));
      return;
    }

    const allowedTypes = ["chat", "game_action", "ready", "start_game", "leave_room"];
    if (!data || typeof data !== "object" || Array.isArray(data) ||
        typeof data.type !== "string" || !allowedTypes.includes(data.type)) {
      log("message_rejected", { reason: "unknown_type", bytes: byteLength });
      socket.send(JSON.stringify({ type: "error", message: "Unknown message type" }));
      return;
    }

    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;

    log("message_received", {
      type: data.type,
      player: playerTag(playerId),
      bytes: byteLength,
      roomSockets: this.state.getWebSockets().length
    });

    this.broadcast({ ...data, playerId }, socket);
  }

  webSocketClose(socket) {
    const attachment = socket.deserializeAttachment();
    const playerId = attachment?.playerId;

    log("disconnected", {
      player: playerTag(playerId),
      roomSockets: this.state.getWebSockets().length
    });

    this.broadcast({ type: "player_left", playerId }, socket);
  }

  webSocketError(socket) {
    const attachment = socket.deserializeAttachment();
    log("websocket_error", { player: playerTag(attachment?.playerId) });
    socket.close(1011, "Connection error");
  }

  broadcast(data, excludedSocket) {
    const message = JSON.stringify(data);
    const sockets = this.state.getWebSockets();
    let sent = 0;
    let failed = 0;

    for (const socket of sockets) {
      if (socket === excludedSocket) continue;
      try {
        socket.send(message);
        sent++;
      } catch (error) {
        failed++;
        log("send_error", {
          player: playerTag(socket.deserializeAttachment()?.playerId),
          error: safeError(error)
        });
        try { socket.close(); } catch {}
      }
    }

    log("broadcast", {
      type: data.type,
      sockets: sockets.length,
      sent,
      failed
    });
  }
}
