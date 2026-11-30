import express, { type Express } from "express";
import { fileURLToPath } from "node:url";
import { config } from "./config";

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

/** Serves the plain HTML/CSS/JS front end from /web plus the small config the browser needs. */
export function mountWeb(app: Express) {
  app.get("/config.json", (_req, res) => {
    res.json({
      authDisabled: config.AUTH_DISABLED,
      network: /testnet/i.test(config.QORE_RPC_URL) ? "Testnet" : /localhost|127\.0\.0\.1/.test(config.QORE_RPC_URL) ? "Local" : "Mainnet",
      auth0Domain: config.AUTH0_DOMAIN,
      auth0ClientId: config.AUTH0_CLIENT_ID,
      auth0Audience: config.AUTH0_AUDIENCE,
    });
  });
  // Auth0's browser library, served from node_modules so there is no CDN dependency.
  app.get("/vendor/auth0-spa-js.js", (_req, res) =>
    res.sendFile(here("../node_modules/@auth0/auth0-spa-js/dist/auth0-spa-js.production.js")),
  );
  app.use(express.static(here("../web")));
}