import type { User } from '../shared/types';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
    /** Access の利用者ID（JWT の sub）。パスワードログインや互換モードでは null。 */
    actorSubject: string | null;
  }
}
