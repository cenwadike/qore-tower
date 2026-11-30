import type { NextFunction, Request, Response } from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { config } from "./config";
import { apikeys } from "./db";
import { hashKey, isApiKey } from "./apikeys";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userId?: string;
      viaApiKey?: boolean;
    }
  }
}

const jwks = config.AUTH0_DOMAIN
  ? createRemoteJWKSet(new URL(`https://${config.AUTH0_DOMAIN}/.well-known/jwks.json`))
  : null;

/**
 * Identifies the caller. Accepts an API key ("Authorization: Bearer qr_...") or, otherwise, an Auth0 access token
 * (or nothing at all when AUTH_DISABLED=true). Sets req.userId.
 */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;

  if (token && isApiKey(token)) {
    try {
      const key = await apikeys.findOne({ hash: hashKey(token) });
      if (!key) return res.status(401).json({ error: "Invalid API key" });
      req.userId = key.userId;
      req.viaApiKey = true;
      if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) {
        apikeys.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date() } }).catch(() => { }); // at most once a minute
      }
      return next();
    } catch {
      return res.status(500).json({ error: "Could not check the API key" });
    }
  }

  if (config.AUTH_DISABLED) {
    req.userId = "dev-user";
    return next();
  }
  if (!token || !jwks) return res.status(401).json({ error: "Missing token" });
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: `https://${config.AUTH0_DOMAIN}/`,
      audience: config.AUTH0_AUDIENCE,
    });
    if (!payload.sub) throw new Error("no sub");
    req.userId = payload.sub;
    next();
  } catch {
    res.status(401).json({ error: "Invalid token" });
  }
}

/** Like requireAuth, but refuses API keys. Used for managing keys, so a leaked key cannot mint more keys. */
export function requireSession(req: Request, res: Response, next: NextFunction) {
  void requireAuth(req, res, () => {
    if (req.viaApiKey) return void res.status(403).json({ error: "Manage API keys while signed in, not with an API key" });
    next();
  });
}