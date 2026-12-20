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
    this.clients = new Map();
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.state.acceptWebSocket(server);

    const playerId = crypto.randomUUID();
    server.serializeAttachment({ playerId });

    server.send(JSON.stringify({
      type: "connected",
      playerId
    }));

    this.broadcast({
      type: "player_joined",
      playerId
    }, server);

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  webSocketMessage(socket, message) {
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

    this.broadcast({
      ...data,
      playerId: attachment?.playerId
    }, socket);
  }

  webSocketClose(socket) {
    const attachment = socket.deserializeAttachment();

    this.broadcast({
      type: "player_left",
      playerId: attachment?.playerId
    }, socket);
  }

  webSocketError(socket) {
    socket.close(1011, "Connection error");
  }

  broadcast(data, excludedSocket) {
    const message = JSON.stringify(data);

    for (const socket of this.state.getWebSockets()) {
      if (socket !== excludedSocket) {
        try {
          socket.send(message);
        } catch {
          socket.close();
        }
      }
    }
  }
}
