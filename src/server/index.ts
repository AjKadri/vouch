import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { config } from './config.js';
import * as jobs from './jobs.js';
import { UserError } from './jobs.js';
import * as fiber from './fiber.js';
import * as funds from './funds.js';
import * as settings from './settings.js';

const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use(express.json({ limit: '4kb' }));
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

app.post('/api/jobs', wrap(async (req, res) => res.status(201).json(await jobs.createJob(req.body ?? {}))));
app.get('/api/t/:token', wrap((req, res) => res.json(jobs.techView(P(req,'token')))));
app.post('/api/t/:token/arrive', wrap((req, res) => res.json(jobs.arrive(P(req,'token'), String(req.body?.code ?? '')))));

app.get('/api/c/:id', wrap((req, res) => res.json(jobs.customerView(P(req,'id'), cookieOf(req, P(req,'id'))))));
app.post('/api/c/:id/accept', wrap((req, res) => {
  const secret = jobs.accept(P(req,'id'));
  res.cookie(cookieName(P(req,'id')), secret, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 7 * 86400_000, path: '/' });
  res.json(jobs.customerView(P(req,'id'), secret));
}));
app.post('/api/c/:id/decline', wrap((req, res) => {
  jobs.decline(P(req,'id'), cookieOf(req, P(req,'id')));
  res.json({ ok: true });
}));

// Static site and single-page-app fallback
const web = resolve(config.webDir);
if (existsSync(web)) {
  app.use(express.static(web, { index: 'index.html' }));
  app.get(/^\/(t|c)\/.*/, (_req, res) => res.sendFile(resolve(web, 'index.html')));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
  console.error('unhandled:', (err as Error)?.message);
  res.status(500).json({ error: 'Something went wrong on our side.' });
});

jobs.recoverOnStart();
setInterval(() => void jobs.tick(), config.tickMs);
setInterval(() => void funds.maintain(), 5000);
app.listen(config.port, config.host, () => console.log(`vouch listening on ${config.host}:${config.port}`));
void fiber; void settings; // keep the import graph explicit for the bundler
