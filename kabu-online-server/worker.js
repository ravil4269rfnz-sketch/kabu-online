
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
      const attachment = socket.deserializeAttachment() || {};
      return attachment?.playerId ? {
        id: attachment.playerId,
        ready: !!attachment.ready,
        host: !!attachment.isHost
      } : null;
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
      "request_game_state",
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

    if (data.type === "request_game_state") {
      await this.sendGameSnapshots();
      return;
    }

    if (data.type === "game_action") {
      const game = await this.state.storage.get("game");
      if (!game || game.status !== "playing") {
        socket.send(JSON.stringify({type:"error",message:"Партия ещё не началась."}));
        return;
      }
      const current = game.players[game.turn];
      if (!current || current.id !== attachment.playerId) {
        socket.send(JSON.stringify({type:"error",message:"Сейчас ход другого игрока."}));
        return;
      }
      if (data.action === "draw_deck" || data.action === "take_discard") {
        if (game.phase !== "draw" || current.drawnCard) {
          socket.send(JSON.stringify({type:"error",message:"Сначала заверши текущее действие."}));
          return;
        }
        let card;
        if (data.action === "draw_deck") {
          if (!game.deck.length) {
            if (game.discard.length <= 1) {
              socket.send(JSON.stringify({type:"error",message:"Колода пуста."}));
              return;
            }
            const top = game.discard.pop();
            game.deck = game.discard.splice(0);
            game.discard = [top];
            for (let i=game.deck.length-1;i>0;i--) { const j=Math.floor(Math.random()*(i+1)); [game.deck[i],game.deck[j]]=[game.deck[j],game.deck[i]]; }
          }
          card = game.deck.pop();
        } else {
          if (!game.discard.length) {
            socket.send(JSON.stringify({type:"error",message:"Сброс пока пуст."}));
            return;
          }
          card = game.discard.pop();
        }
        current.drawnCard = card;
        game.phase = "discard";
        await this.state.storage.put("game",game);
        await this.sendGameSnapshots();
        return;
      }
      if (data.action === "discard_drawn") {
        if (game.phase !== "discard" || !current.drawnCard) {
          socket.send(JSON.stringify({type:"error",message:"Сначала возьми карту."}));
          return;
        }
        game.discard.push(current.drawnCard);
        delete current.drawnCard;
        current.known = Array.from(new Set([...(current.known||[])]));
        game.phase = "draw";
        game.turn = (game.turn + 1) % game.players.length;
        await this.state.storage.put("game",game);
        await this.sendGameSnapshots();
        return;
      }
      if (data.action === "swap_drawn") {
        const index = Number(data.cardIndex);
        if (game.phase !== "discard" || !current.drawnCard || !Number.isInteger(index) || index<0 || index>=current.cards.length) {
          socket.send(JSON.stringify({type:"error",message:"Выбери одну из своих четырёх карт для обмена."}));
          return;
        }
        const old = current.cards[index];
        current.cards[index] = current.drawnCard;
        current.known = Array.from(new Set([...(current.known||[]).filter(i=>i!==index),index]));
        game.discard.push(old);
        delete current.drawnCard;
        game.phase = "draw";
        game.turn = (game.turn + 1) % game.players.length;
        await this.state.storage.put("game",game);
        await this.sendGameSnapshots();
        return;
      }
      socket.send(JSON.stringify({type:"error",message:"Неизвестное игровое действие."}));
      return;
    }

    if (data.type === "ready") {
      socket.serializeAttachment({ ...attachment, ready: !!data.ready, lastSeen: Date.now() });
      this.broadcastPresence();
      this.broadcast({ type: "ready", playerId: attachment.playerId, ready: !!data.ready }, socket);
      return;
    }

    if (data.type === "start_game") {
      try { socket.send(JSON.stringify({ type: "start_game_received" })); } catch (sendError) { console.log("KABU START RECEIPT SEND ERROR:", String(sendError)); }
      try {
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
        const existing = await this.state.storage.get("game");
        const activeIds = active.map(s => s.deserializeAttachment()?.playerId).filter(Boolean);
        const existingMatchesRoom = existing?.status === "playing"
          && Array.isArray(existing.players)
          && existing.players.length === activeIds.length
          && activeIds.every(id => existing.players.some(p => p.id === id));
        if (existingMatchesRoom) {
          await this.sendGameSnapshots();
          socket.send(JSON.stringify({ type: "start_game_ack", status: "already_playing" }));
          return;
        }
        // A room may contain an old saved game after players reconnect with new socket IDs.
        // In that case the old private hands cannot be matched to the current players, so deal afresh.
        if (existing?.status === "playing") {
          console.log("KABU: stale game detected; dealing a fresh hand for current players", activeIds);
          await this.state.storage.delete("game");
        }
        const suits = ["♠", "♥", "♦", "♣"];
        const ranks = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
        const deck = [];
        for (const suit of suits) for (const rank of ranks) deck.push({ r: rank, s: suit });
        deck.push({ r: "★", s: "JOKER" }, { r: "★", s: "JOKER" });
        for (let i = deck.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [deck[i], deck[j]] = [deck[j], deck[i]];
        }
        const gamePlayers = active.map((s, index) => {
          const a = s.deserializeAttachment();
          if (!a?.playerId) throw new Error("У подключённого игрока отсутствует playerId.");
          return { id: a.playerId, name: "Игрок " + (index + 1), cards: deck.splice(0, 4), score: 0, known: [2, 3], connected: true };
        });
        const topDiscard = deck.pop();
        const game = {
          status: "playing", round: 1, turn: 0, phase: "draw",
          players: gamePlayers, deck, discard: [topDiscard],
          createdAt: Date.now()
        };
        await this.state.storage.put("game", game);
        await this.sendGameSnapshots();
        this.broadcast({ type: "game_started", playerCount: gamePlayers.length, round: 1, turn: gamePlayers[0].id });
        socket.send(JSON.stringify({ type: "start_game_ack", status: "started", playerCount: gamePlayers.length }));
      } catch (error) {
        console.log("KABU START GAME ERROR:", error?.stack || String(error));
        try { socket.send(JSON.stringify({ type: "error", message: "Сервер не смог начать раздачу: " + String(error?.message || error) })); } catch {}
      }
      return;
    }

    this.broadcast({
      ...data,
      playerId: attachment.playerId
    }, socket);
  }

  async sendGameSnapshots() {
    const game = await this.state.storage.get("game");
    if (!game) return;
    for (const socket of this.state.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const a = socket.deserializeAttachment();
      const own = game.players.find(p => p.id === a?.playerId);
      if (!own) continue;
      const opponents = game.players.filter(p => p.id !== own.id).map(p => ({
        id: p.id, name: p.name, cardCount: p.cards.length, score: p.score
      }));
      socket.send(JSON.stringify({
        type: "game_state",
        status: game.status,
        round: game.round,
        turn: game.players[game.turn]?.id || null,
        phase: game.phase,
        own: { id: own.id, name: own.name, cards: own.cards, known: own.known, score: own.score, drawnCard: own.drawnCard || null },
        opponents,
        discardTop: game.discard[game.discard.length - 1] || null,
        deckCount: game.deck.length
      }));
    }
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
