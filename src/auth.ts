import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyRequest } from 'fastify';
import jwt from 'jsonwebtoken';
import { forbidden, unauthorized } from './errors.ts';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface Actor { id: string; role: Role }

declare module 'fastify' {
  interface FastifyRequest { actor: Actor; rawBody?: Buffer }
}

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}
export async function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(await scryptAsync(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
}

export const signToken = (secret: string, actor: Actor) =>
  jwt.sign({ role: actor.role }, secret, { subject: actor.id, expiresIn: '24h', algorithm: 'HS256' });

export function verifyToken(secret: string, token: string): Actor {
  try {
    const p = jwt.verify(token, secret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    return { id: p.sub!, role: p.role };
  } catch {
    throw unauthorized();
  }
}

/** Route guard. `queryToken` also accepts ?token=, because browser EventSource cannot set headers. */
export function authenticate(secret: string, roles?: Role[], opts: { queryToken?: boolean } = {}) {
  return async (req: FastifyRequest) => {
    const header = req.headers.authorization;
    let token = header?.match(/^Bearer (.+)$/i)?.[1];
    if (!token && opts.queryToken) token = (req.query as any)?.token;
    if (!token) throw unauthorized();
    req.actor = verifyToken(secret, token);
    if (roles && !roles.includes(req.actor.role)) {
      throw forbidden(`This endpoint is for: ${roles.join(', ')}`);
    }
  };
}
