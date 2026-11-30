/**
 * CosmJS only opens a streaming connection for ws:// or wss:// URLs. Given http(s):// it builds a
 * plain HTTP client that cannot subscribe ("This RPC client type cannot subscribe to events"),
 * even though the SDK docs say http(s) is upgraded. So we convert it ourselves.
 * CosmJS appends "/websocket" on its own, so strip it if the user already included it.
 */
export function toWebsocketUrl(url: string): string {
    const u = url.trim().replace(/\/+$/, "").replace(/\/websocket$/, "");
    if (u.startsWith("https://")) return "wss://" + u.slice("https://".length);
    if (u.startsWith("http://")) return "ws://" + u.slice("http://".length);
    return u;
}