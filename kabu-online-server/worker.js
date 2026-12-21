
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/") {
      return new Response("KABU Online Server is running");
    }

    if (url.pathname.startsWith("/room/")) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("WebSocket connection required", {
          status: 426
        });
      }

      const roomId = url.pathname.split("/")[2];

      if (!roomId || !/^[a-zA-Z0-9_-]{3,32}$/.test(roomId)) {
        return new Response("Invalid room ID", { status: 400 });
      }

      const id = env.KABU_ROOM.idFromName(roomId);
      const room = env.KABU_ROOM.get(id);

      return room.fetch(request);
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

    this.state.acceptWebSocket(server);

    const playerId = crypto.randomUUID();
    let hostId = await this.state.storage.get("hostId");
    const isHost = !hostId;
    if (isHost) {
      hostId = playerId;
      await this.state.storage.put("hostId", hostId);
    }
    server.serializeAttachment({ playerId, lastSeen: Date.now(), ready: false, joinedAt: Date.now(), isHost });
    await this.state.storage.setAlarm(Date.now() + 15000);

    // Build the room snapshot only after accepting the new socket.
    const players = this.state.getWebSockets().map(socket => {
      const attachment = socket.deserializeAttachment();
      return attachment?.playerId;
    }).filter(Boolean);

    server.send(JSON.stringify({
      type: "connected",
      playerId,
      players
    }));

    this.broadcast({
      type: "player_joined",
      playerId
    }, server);

    this.broadcastPresence();
    console.log("KABU CONNECTED:", playerId);

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  async webSocketMessage(socket, message) {
    let data;

    try {
      data = JSON.parse(message);
    } catch {
      socket.send(JSON.stringify({
        type: "error",
        message: "Invalid message"
      }));
      return;
    }

    if (data?.type === "heartbeat") {
      const a = socket.deserializeAttachment();
      if (a) socket.serializeAttachment({ ...a, lastSeen: Date.now() });
      this.broadcastPresence();
      return;
    }

    const allowedTypes = [
      "chat",
      "game_action",
      "ready",
      "start_game",
      "leave_room"
    ];

    if (!data || !allowedTypes.includes(data.type)) {
      socket.send(JSON.stringify({
        type: "error",
        message: "Unknown message type"
      }));
      return;
    }

    const attachment = socket.deserializeAttachment();
    if (!attachment?.playerId) return;

    console.log("KABU RECEIVED:", data.type, attachment.playerId);

    if (data.type === "ready") {
      socket.serializeAttachment({ ...attachment, ready: !!data.ready, lastSeen: Date.now() });
      this.broadcastPresence();
      this.broadcast({ type: "ready", playerId: attachment.playerId, ready: !!data.ready }, socket);
      return;
    }

    if (data.type === "start_game") {
      const hostId = await this.state.storage.get("hostId");
      const active = this.state.getWebSockets().filter(s => s.readyState === WebSocket.OPEN);
      const allReady = active.length >= 2 && active.every(s => s.deserializeAttachment()?.ready);
      if (attachment.playerId !== hostId) {
        socket.send(JSON.stringify({ type: "error", message: "Начать игру может только создатель комнаты." }));
        return;
      }
      if (!allReady) {
        socket.send(JSON.stringify({ type: "error", message: "Для начала игры нужно минимум два игрока, и все должны нажать «Я готов»." }));
        return;
      }
      this.broadcast({ type: "game_lobby_ready", playerCount: active.length });
      return;
    }

    this.broadcast({
      ...data,
      playerId: attachment.playerId
    }, socket);
  }

  webSocketClose(socket) {
    const attachment = socket.deserializeAttachment();

    console.log("KABU DISCONNECTED:", attachment?.playerId);

    this.broadcast({
      type: "player_left",
      playerId: attachment?.playerId
    }, socket);
    this.broadcastPresence(attachment?.playerId);
    this.reassignHost();
  }

  webSocketError(socket) {
    console.log("KABU WEBSOCKET ERROR");
    socket.close(1011, "Connection error");
  }

  async alarm() {
    const now = Date.now();
    for (const socket of this.state.getWebSockets()) {
      const a = socket.deserializeAttachment();
      if (!a?.lastSeen || now - a.lastSeen > 45000) {
        try { socket.close(1000, "Inactive"); } catch {}
      }
    }
    this.broadcastPresence();
    if (this.state.getWebSockets().some(s => s.readyState === WebSocket.OPEN)) {
      await this.state.storage.setAlarm(now + 15000);
    }
  }

  broadcastPresence(excludedId) {
    const sockets = this.state.getWebSockets().filter(s => {
      const id = s.deserializeAttachment()?.playerId;
      return id && id !== excludedId && s.readyState === WebSocket.OPEN && Date.now() - (s.deserializeAttachment()?.lastSeen || 0) <= 45000;
    });
    const players = sockets.map(s => {
      const a = s.deserializeAttachment() || {};
      return { id: a.playerId, ready: !!a.ready, host: !!a.isHost };
    });
    const message = JSON.stringify({type: "presence", players});
    for (const s of sockets) {
      try { s.send(message); } catch (e) { console.log("Presence send failed", String(e)); }
    }
  }

  async reassignHost() {
    const sockets = this.state.getWebSockets().filter(s => s.readyState === WebSocket.OPEN);
    const currentHost = await this.state.storage.get("hostId");
    if (sockets.some(s => s.deserializeAttachment()?.playerId === currentHost)) return;
    const next = sockets.sort((a, b) =>
      (a.deserializeAttachment()?.joinedAt || 0) - (b.deserializeAttachment()?.joinedAt || 0)
    )[0];
    if (!next) {
      await this.state.storage.delete("hostId");
      return;
    }
    const a = next.deserializeAttachment();
    next.serializeAttachment({ ...a, isHost: true });
    await this.state.storage.put("hostId", a.playerId);
    this.broadcast({ type: "host_changed", playerId: a.playerId });
    this.broadcastPresence();
  }

  broadcast(data, excludedSocket) {
    const message = JSON.stringify(data);
    const sockets = this.state.getWebSockets();
    let sent = 0;

    console.log("KABU BROADCAST:", {
      type: data.type,
      totalSockets: sockets.length
    });

    for (const socket of sockets) {
      if (socket !== excludedSocket) {
        try {
          socket.send(message);
          sent++;
        } catch (error) {
          console.log("KABU SEND ERROR:", String(error));
          socket.close();
        }
      }
    }

    console.log("KABU SENT:", sent);
  }
}
