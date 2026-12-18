import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import * as jobs from './jobs.js';
import { UserError } from './jobs.js';
import * as fiber from './fiber.js';
import * as funds from './funds.js';
import * as settings from './settings.js';
import { withPreview, withSitePreview } from './preview.js';
import { ipHash, requestLimit } from './limits.js';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use(express.json({ limit: '4kb' }));
app.use('/api', requestLimit);
app.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const P = (req: Request, k: string) => String(req.params[k]);
const cookieName = (id: string) => `vc_${id}`;
function cookieOf(req: Request, id: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === cookieName(id)) return v.join('=');
  }
}
const wrap = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) => (req: Request, res: Response, next: NextFunction) =>
  Promise.resolve(fn(req, res)).catch(next);

app.get('/api/health', (_req, res) => res.json({ ok: true }));

// Public, no secrets: how full Vouch is.
app.get('/api/status', wrap(async (_req, res) => {
  const held = jobs.heldSummary();
  res.json({ ok: true, heldSlices: held.total, perChannel: held.perChannel, capacityPerChannel: config.maxHeldPerChannel, paused: funds.fundsLow() });
}));

// An anonymous visitor id, kept in a cookie, so one browser can't lock many bonds. The network address backs it up.
const VISITOR = 'vv';
function visitorOf(req: Request): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === VISITOR && /^[\w-]{16,64}$/.test(v.join('='))) return v.join('=');
  }
}
app.post('/api/jobs', wrap(async (req, res) => {
  let visitor = visitorOf(req);
  if (!visitor) {
    visitor = randomBytes(16).toString('base64url');
    res.cookie(VISITOR, visitor, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 365 * 86400_000, path: '/' });
  }
  res.status(201).json(await jobs.createJob(req.body ?? {}, { visitor, ipHash: ipHash(req.ip) }));
}));
app.get('/api/t/:token', wrap((req, res) => res.json(jobs.techView(P(req,'token')))));
app.post('/api/t/:token/withdraw', wrap((req, res) => { jobs.withdraw(P(req,'token')); res.json({ ok: true }); }));
app.post('/api/t/:token/here', wrap((req, res) => res.json(jobs.here(P(req,'token')))));
app.post('/api/t/:token/late', wrap((req, res) => { jobs.requestLate(P(req,'token'), req.body?.minutes); res.json({ ok: true }); }));
app.post('/api/t/:token/arrive', wrap((req, res) => res.json(jobs.arrive(P(req,'token'), String(req.body?.code ?? '')))));

app.get('/api/c/:id', wrap((req, res) => res.json(jobs.customerView(P(req,'id'), cookieOf(req, P(req,'id'))))));
app.post('/api/c/:id/accept', wrap((req, res) => {
  const secret = jobs.accept(P(req,'id'));
  res.cookie(cookieName(P(req,'id')), secret, { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 7 * 86400_000, path: '/' });
  res.json(jobs.customerView(P(req,'id'), secret));
}));
app.post('/api/c/:id/claim', wrap((req, res) => {
  const secret = jobs.claim(P(req,'id'), String(req.body?.secret ?? ''));
  res.cookie(cookieName(P(req,'id')), secret, { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 7 * 86400_000, path: '/' });
  res.json(jobs.customerView(P(req,'id'), secret));
}));
// Everything below needs the customer's own secret, which only the browser that accepted holds. The server checks it every time.
app.post('/api/c/:id/confirm', wrap((req, res) => res.json(jobs.answerHere(P(req,'id'), cookieOf(req, P(req,'id')), req.body?.answer))));
app.post('/api/c/:id/late', wrap((req, res) => { jobs.answerLate(P(req,'id'), cookieOf(req, P(req,'id')), req.body?.accept); res.json({ ok: true }); }));
app.post('/api/c/:id/cancel', wrap((req, res) => res.json(jobs.cancel(P(req,'id'), cookieOf(req, P(req,'id'))))));
app.post('/api/c/:id/decline', wrap((req, res) => {
  jobs.decline(P(req,'id'), cookieOf(req, P(req,'id')));
  res.json({ ok: true });
}));

// Static site and single-page-app fallback
const web = resolve(config.webDir);
if (existsSync(web)) {
  // Built files under /assets carry a hash in their name, so they can be kept.
  app.use(express.static(web, { index: false, setHeaders: (res, path) => { if (path.includes('/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable'); } }));
  const shell = () => readFileSync(resolve(web, 'index.html'), 'utf8');
  // The landing page and the app carry the site's own preview.
  app.get(['/', '/app'], (req, res) => { res.type('html').send(withSitePreview(shell(), `${req.protocol}://${req.get('host') ?? ''}`, req.path)); });
  // The technician's page is private: keep it out of search engines. It carries no preview.
  app.get(/^\/t\/.*/, (_req, res) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.type('html').send(shell()); });
  // The customer link is what gets pasted into WhatsApp. Whatever fetches it for a preview only ever reads: opening the
  // page changes nothing, and accepting takes a deliberate POST. The preview is the same for every job and names nobody.
  app.get(/^\/c\/.*/, (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.type('html').send(withPreview(shell(), `${req.protocol}://${req.get('host') ?? ''}${req.path}`));
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof UserError) {
    if (err.retryAfter) res.setHeader('Retry-After', String(err.retryAfter));
    return res.status(err.status).json({ error: err.message, ...(err.retryAfter ? { retryAfterSeconds: err.retryAfter } : {}) });
  }
  console.error('unhandled:', (err as Error)?.message);
  res.status(500).json({ error: 'Something went wrong on our side.' });
});

void fiber; void settings; // keep the import graph explicit for the bundler
