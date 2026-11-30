import { test } from "node:test";
import assert from "node:assert/strict";
import { toWebsocketUrl } from "../server/url";

test("https becomes wss, http becomes ws", () => {
    assert.equal(toWebsocketUrl("https://rpc-testnet.qore.host"), "wss://rpc-testnet.qore.host");
    assert.equal(toWebsocketUrl("http://localhost:26657"), "ws://localhost:26657");
});
test("ws and wss are left alone", () => {
    assert.equal(toWebsocketUrl("wss://rpc.example.com"), "wss://rpc.example.com");
    assert.equal(toWebsocketUrl("ws://localhost:26657"), "ws://localhost:26657");
});
test("trailing slash and an existing /websocket suffix are removed (CosmJS adds it)", () => {
    assert.equal(toWebsocketUrl("https://rpc.example.com/"), "wss://rpc.example.com");
    assert.equal(toWebsocketUrl("wss://rpc.example.com/websocket"), "wss://rpc.example.com");
    assert.equal(toWebsocketUrl("https://rpc.example.com/websocket/"), "wss://rpc.example.com");
});
