import test from "node:test";
import assert from "node:assert/strict";
import { KabuRoom, roomPlayers } from "./worker.js";

function makeSocket(playerId) {
  const sent = [];
  return {
    sent,
    serializeAttachment(value) { this.attachment = value; },
    deserializeAttachment() { return { playerId }; },
    send(value) { sent.push(JSON.parse(value)); },
    close() { this.closed = true; }
  };
}

function makeRoom(sockets) {
  return new KabuRoom({
    getWebSockets() { return sockets; }
  }, {});
}

test("relays a valid chat message to other players, not sender", () => {
  const sender = makeSocket("player-a");
  const receiver = makeSocket("player-b");
  const room = makeRoom([sender, receiver]);

  room.webSocketMessage(sender, JSON.stringify({ type: "chat", text: "hello" }));

  assert.equal(sender.sent.length, 0);
  assert.equal(receiver.sent.length, 1);
  assert.deepEqual(receiver.sent[0], {
    type: "chat",
    text: "hello",
    playerId: "player-a"
  });
});

test("rejects invalid JSON", () => {
  const sender = makeSocket("player-a");
  const room = makeRoom([sender]);

  room.webSocketMessage(sender, "{bad json");

  assert.equal(sender.sent[0].type, "error");
  assert.equal(sender.sent[0].message, "Invalid message");
});

test("rejects unknown message types", () => {
  const sender = makeSocket("player-a");
  const room = makeRoom([sender]);

  room.webSocketMessage(sender, JSON.stringify({ type: "admin" }));

  assert.equal(sender.sent[0].type, "error");
  assert.equal(sender.sent[0].message, "Unknown message type");
});

test("rejects oversized messages", () => {
  const sender = makeSocket("player-a");
  const room = makeRoom([sender]);

  room.webSocketMessage(sender, JSON.stringify({
    type: "chat",
    text: "x".repeat(17 * 1024)
  }));

  assert.equal(sender.sent[0].type, "error");
  assert.equal(sender.sent[0].message, "Message too large");
});

test("room snapshot lists all currently connected players", () => {
  const first = makeSocket("player-a");
  const second = makeSocket("player-b");
  const third = makeSocket("player-c");

  assert.deepEqual(roomPlayers([first, second, third]), [
    "player-a",
    "player-b",
    "player-c"
  ]);
});

test("room snapshot ignores sockets without a valid player ID", () => {
  const valid = makeSocket("player-a");
  const invalid = {
    deserializeAttachment() { return {}; }
  };

  assert.deepEqual(roomPlayers([valid, invalid]), ["player-a"]);
});
