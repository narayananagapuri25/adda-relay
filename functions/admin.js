import { handleAdmin } from '../src/admin.js';

export const onRequest = ({ request, env }) =>
  handleAdmin(request, env, (a, b) => crypto.subtle.timingSafeEqual(a, b));
