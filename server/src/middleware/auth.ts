import {createHmac, timingSafeEqual} from 'node:crypto';
import type {RequestHandler, Response} from 'express';
import {sendError} from '../http-errors.js';

/** The admin the access token belongs to, as the panel reads it. */
export interface AdminUser {
  id: string;
  email?: string;
  role: string;
  /** The token itself, forwarded to the gateway on every call made for this admin. */
  token: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      admin?: AdminUser;
    }
  }
}

export const ADMIN_ROLE = 'ADMIN';

/**
 * Lets only a staff token through to the panel API.
 *
 * The signature is verified here with the shared secret. The audit trail (US-37) is served from
 * the panel's own database without a gateway hop, so a forged token would otherwise read it
 * before any service could reject it. Expiry is enforced too, for the same reason.
 */
export function requireAdmin(secret: string): RequestHandler {
  return (req, res, next) => {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      sendError(
        req,
        res,
        401,
        'Authentication is required to access this resource',
      );
      return;
    }
    const token = header.slice('Bearer '.length).trim();
    const claims = verifyToken(token, secret);
    if (!claims || typeof claims.sub !== 'string' || !claims.sub) {
      sendError(req, res, 401, 'Invalid or expired token');
      return;
    }
    if (claims.role !== ADMIN_ROLE) {
      sendError(
        req,
        res,
        403,
        'Only ShareWay staff can use the administration panel',
      );
      return;
    }
    res.locals.admin = {
      id: claims.sub,
      email: typeof claims.email === 'string' ? claims.email : undefined,
      role: claims.role,
      token,
    };
    next();
  };
}

/**
 * Claims of a token after its HS256 signature is checked against the shared secret and its expiry
 * is in the future; undefined when the token is malformed, signed with another algorithm or
 * secret, or already expired.
 */
export function verifyToken(
  token: string,
  secret: string,
): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return undefined;
  }
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    return undefined;
  }
  const header = decodeSegment(headerPart);
  if (!header || header.alg !== 'HS256') {
    return undefined;
  }
  const expected = createHmac('sha256', secret)
    .update(`${headerPart}.${payloadPart}`)
    .digest();
  const provided = Buffer.from(signaturePart, 'base64url');
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return undefined;
  }
  const claims = decodeSegment(payloadPart);
  if (
    !claims ||
    typeof claims.exp !== 'number' ||
    claims.exp * 1000 <= Date.now()
  ) {
    return undefined;
  }
  return claims;
}

/** Claims of a token, without checking its signature; undefined when it is not a JWT. */
export function readClaims(token: string): Record<string, unknown> | undefined {
  return decodeSegment(token.split('.')[1]);
}

/** Decodes one base64url JSON segment of a token; undefined when it is missing or not an object. */
function decodeSegment(
  segment: string | undefined,
): Record<string, unknown> | undefined {
  if (!segment) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(
      Buffer.from(segment, 'base64url').toString('utf8'),
    );
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    return value as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** The admin of the request; only called from routes that sit behind requireAdmin. */
export function admin(res: Response): AdminUser {
  const user = res.locals.admin;
  if (!user) {
    throw new Error('The route is not behind requireAdmin');
  }
  return user;
}
