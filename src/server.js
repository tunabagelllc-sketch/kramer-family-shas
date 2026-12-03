const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const db = require('./db');
const { TRACKS, GENERATIONS, hebNum, ranges, sefariaUrl } = require('./data');

const FAMILY_NAME = process.env.FAMILY_NAME || 'Kramer';
const SELF_GENERATIONS = GENERATIONS.filter((g) => g !== 'Zaidy & Bubby');
const FAMILY_CODE = process.env.FAMILY_CODE || '';
// Optional master PIN (6–12 digits, set in Render). Typed in the family-code box, it signs in straight as the main admin.
const MASTER_PIN = /^\d{6,12}$/.test(process.env.MASTER_PIN || '') ? process.env.MASTER_PIN : '';
const PORT = process.env.PORT || 3000;
// Changes on every deploy so browsers fetch the new CSS/JS instead of a cached copy.
const ASSET_V = (process.env.RENDER_GIT_COMMIT || String(Date.now())).slice(0, 8);
const PROD = process.env.NODE_ENV === 'production';
// Family siyum target: first candle of Chanukah 5788, Friday Dec 24, 2027 (about sundown, New York time).
const SIYUM_DATE = new Date(process.env.SIYUM_DATE || '2027-12-24T16:30:00-05:00');
const SIYUM_LABEL = process.env.SIYUM_LABEL || 'Chanukah 5788 · Friday evening, December 24, 2027';

if (PROD && (!FAMILY_CODE || !process.env.SESSION_SECRET)) {
  console.error('FAMILY_CODE and SESSION_SECRET must be set.');
  process.exit(1);
}

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", 'https://fonts.googleapis.com'],
      styleSrcAttr: ["'unsafe-inline'"],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:'],
      scriptSrc: ["'self'"],
      formAction: ["'self'"],
    },
  },
}));
app.use(express.static(path.join(__dirname, '..', 'public'), { maxAge: '1h' }));
app.use(express.urlencoded({ extended: false, limit: '50kb' }));
app.get('/healthz', (req, res) => res.send('ok'));

app.use(session({
  store: new PgSession({ pool: db.pool, schemaName: db.SCHEMA, tableName: 'session', createTableIfMissing: false }),
  secret: process.env.SESSION_SECRET || 'dev-session-secret',
  name: 'kfs',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  // A device stays signed in to the family for a year; each person still enters their PIN.
  cookie: { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 365 * 24 * 3600 * 1000 },
}));

// Helpers available in every view
app.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = crypto.randomBytes(18).toString('hex');
  res.locals.csrf = req.session.csrf;
  res.locals.familyName = FAMILY_NAME;
  res.locals.v = ASSET_V;
  res.locals.me = null;
  res.locals.flash = req.session.flash || null;
  res.locals.hebNum = hebNum;
  const msLeft = Math.max(0, SIYUM_DATE - Date.now());
  res.locals.siyum = { iso: SIYUM_DATE.toISOString(), label: SIYUM_LABEL, days: Math.ceil(msLeft / 86400000) };
  delete req.session.flash;
  req.flash = (type, msg) => { req.session.flash = { type, msg }; };
  next();
});

// CSRF check on every form post
app.use((req, res, next) => {
  if (req.method !== 'POST') return next();
  const t = req.body && req.body._csrf;
  if (!t || t !== req.session.csrf) return res.status(403).send('This form expired. Go back, refresh the page and try again.');
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function requireFamily(req, res, next) {
  if (req.session.family) return next();
  res.redirect('/');
}

const loadMe = wrap(async (req, res, next) => {
  res.locals.actingAdmin = null;
  // An admin "acting as" someone else: personId is that person, adminId is the admin.
  if (req.session.adminId) {
    const admin = await db.one('SELECT id, name, is_admin FROM people WHERE id = $1', [req.session.adminId]);
    if (!admin || !admin.is_admin) { delete req.session.adminId; delete req.session.personId; }
    else if (req.session.personId === admin.id) delete req.session.adminId;
    else { res.locals.actingAdmin = admin; req.actingAdmin = admin; }
  }
  if (req.session.personId) {
    const me = await db.one('SELECT id, name, generation, is_admin FROM people WHERE id = $1', [req.session.personId]);
    if (!me) { delete req.session.personId; if (req.actingAdmin) { req.session.personId = req.actingAdmin.id; delete req.session.adminId; return res.redirect('/admin'); } }
    res.locals.me = me;
    req.me = me;
  }
  next();
});

function requirePerson(req, res, next) {
  if (req.me) return next();
  res.redirect('/');
}
function requireAdmin(req, res, next) {
  if (req.me && req.me.is_admin) return next();
  res.status(403).send('Only a family admin can do that.');
}

const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: 'Too many tries. Wait 15 minutes and try again.' });
const pinLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: 'Too many PIN tries. Wait 15 minutes and try again.' });

function sameCode(a, b) {
  const x = Buffer.from(String(a).trim().toUpperCase());
  const y = Buffer.from(String(b).trim().toUpperCase());
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const validPin = (p) => /^\d{4}$/.test(String(p || ''));
const cleanName = (n) => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 60);
const isMaster = (pin) => !!MASTER_PIN && sameCode(String(pin || ''), MASTER_PIN);

// Master PIN: sign in straight as the main admin (the first admin, who set up the site).
async function masterSignIn(req) {
  const owner = await db.one('SELECT id FROM people WHERE is_admin ORDER BY id LIMIT 1');
  req.session.family = true;
  delete req.session.adminId;
  if (owner) req.session.personId = owner.id;
  return owner ? '/admin' : '/';
}

// ---------- Family code ----------
// The home page itself asks for the family code when this device isn't signed in yet.
function joinHandler(req, res, next) {
  if (isMaster(req.body.code)) return masterSignIn(req).then((to) => res.redirect(to)).catch(next);
  if (FAMILY_CODE && sameCode(req.body.code || '', FAMILY_CODE)) {
    req.session.family = true;
    return res.redirect('/');
  }
  res.status(401).render('join', { error: 'That code didn’t match. Ask the family admin for the code.' });
}
app.get('/', (req, res, next) => (req.session.family ? next() : res.render('join', { error: null })));
app.post('/', codeLimiter, joinHandler);
// Old /join links still work
app.get('/join', (req, res) => res.redirect('/'));
app.post('/join', codeLimiter, joinHandler);

app.use(requireFamily, loadMe);

// ---------- First-time setup: the first person becomes the admin ----------
app.get('/setup', wrap(async (req, res) => {
  const n = await db.one('SELECT count(*)::int AS n FROM people');
  if (n.n > 0) return res.redirect('/');
  res.render('setup', { generations: GENERATIONS, error: null });
}));
app.post('/setup', wrap(async (req, res) => {
  const n = await db.one('SELECT count(*)::int AS n FROM people');
  if (n.n > 0) return res.redirect('/');
  const name = cleanName(req.body.name);
  const gen = GENERATIONS.includes(req.body.generation) ? req.body.generation : GENERATIONS[0];
  if (!name || !validPin(req.body.pin)) {
    return res.render('setup', { generations: GENERATIONS, error: 'Enter your name and a 4-digit PIN.' });
  }
  const p = await db.one('INSERT INTO people (name, generation, pin_hash, is_admin) VALUES ($1,$2,$3,true) RETURNING id',
    [name, gen, await bcrypt.hash(req.body.pin, 10)]);
  req.session.personId = p.id;
  req.flash('ok', 'You’re set up as the family admin. Add everyone else from the Admin page.');
  res.redirect('/admin');
}));

// ---------- Who's learning ----------
const labelOf = (t, x) => t.prefix + x.name;

// Every track works in rounds. The open round (where new picks go) is the lowest round that
// isn't fully taken yet; a new round opens only once the one before it is completely taken.
async function roundStats(t) {
  return db.many(`SELECT round, count(*)::int AS taken, count(learned_at)::int AS learned
    FROM claims WHERE track = $1 GROUP BY round ORDER BY round`, [t.key]);
}
function openRoundFrom(t, stats) {
  let r = 1;
  for (const s of stats) { if (s.round === r && s.taken >= t.total) r++; else if (s.round > r) break; }
  return r;
}
const roundFor = async (t) => openRoundFrom(t, await roundStats(t));
async function finishedRounds(t) {
  return (await roundStats(t)).filter((s) => s.learned >= t.total).length;
}

async function summaries() {
  const rows = await db.many(`SELECT person_id, track, masechta, round, array_agg(unit ORDER BY unit) AS units,
      count(learned_at)::int AS learned FROM claims GROUP BY person_id, track, masechta, round ORDER BY min(claimed_at)`);
  const by = {};
  for (const r of rows) {
    const t = TRACKS[r.track]; const x = t && t.byKey[r.masechta]; if (!x) continue;
    const rnd = r.round > 1 ? ` · Round ${r.round}` : '';
    const what = r.units.length === x.count ? `${labelOf(t, x)} · whole${rnd}` : `${t.prefix}${t.rangePrefix}${ranges(r.units)}${rnd}`;
    (by[r.person_id] = by[r.person_id] || []).push({ what, done: r.learned, of: r.units.length, unitsWord: t.many, track: t.key, trackName: t.name });
  }
  return by;
}

app.get('/', wrap(async (req, res) => {
  const people = await db.many('SELECT id, name, generation, is_admin FROM people ORDER BY created_at, id');
  if (!people.length) return res.redirect('/setup');
  const sums = await summaries();
  const groups = GENERATIONS.map((g) => ({ label: g, people: people.filter((p) => p.generation === g) })).filter((g) => g.people.length);
  const totals = await trackTotals();
  res.render('who', { groups, sums, totals, people, generations: SELF_GENERATIONS, countdown: { totals } });
}));

app.get('/pin/:id', wrap(async (req, res) => {
  const person = await db.one('SELECT id, name, (pin_hash IS NOT NULL) AS has_pin FROM people WHERE id = $1', [req.params.id]);
  if (!person) return res.redirect('/');
  res.render('pin', { person, error: null });
}));
app.post('/pin/:id', pinLimiter, wrap(async (req, res) => {
  const person = await db.one('SELECT id, name, pin_hash, (pin_hash IS NOT NULL) AS has_pin FROM people WHERE id = $1', [req.params.id]);
  if (!person) return res.redirect('/');
  if (person.pin_hash && validPin(req.body.pin) && await bcrypt.compare(req.body.pin, person.pin_hash)) {
    req.session.personId = person.id;
    delete req.session.adminId;
    return res.redirect('/plan');
  }
  res.status(401).render('pin', { person, error: 'Wrong PIN. Try again.' });
}));
// Sign in from the home page: pick your name from the list and enter your PIN.
app.post('/signin', pinLimiter, wrap(async (req, res) => {
  const person = await db.one('SELECT id, name, pin_hash FROM people WHERE id = $1', [parseInt(req.body.person_id, 10) || 0]);
  if (person && !person.pin_hash) {
    req.flash('err', `${person.name} doesn’t have a PIN yet. Ask the family admin to set one.`);
    return res.redirect('/#signin');
  }
  if (person && validPin(req.body.pin) && await bcrypt.compare(req.body.pin, person.pin_hash)) {
    req.session.personId = person.id;
    delete req.session.adminId;
    req.flash('ok', `Welcome, ${person.name}! Pick a masechta, or a few blatt or perakim.`);
    return res.redirect('/learn');
  }
  req.flash('err', person ? 'That PIN didn’t match. Try again, or ask the family admin to reset it.' : 'Pick your name from the list first.');
  res.redirect('/#signin');
}));

// First time here: add yourself with your own name and PIN.
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 15, standardHeaders: true, legacyHeaders: false,
  message: 'Too many sign-ups from this device. Try again later.' });
app.post('/register', registerLimiter, wrap(async (req, res) => {
  const name = cleanName(req.body.name);
  // Zaidy & Bubby are added by an admin, not through self sign-up.
  const gen = SELF_GENERATIONS.includes(req.body.generation) ? req.body.generation : null;
  if (!name || !gen || !validPin(req.body.pin)) {
    req.flash('err', 'To add yourself, enter your name, pick your generation and choose a 4-digit PIN.');
    return res.redirect('/#register');
  }
  if (req.body.pin !== req.body.pin2) {
    req.flash('err', 'The two PINs didn’t match. Try again.');
    return res.redirect('/#register');
  }
  const dup = await db.one('SELECT id FROM people WHERE lower(name) = lower($1)', [name]);
  if (dup) {
    req.flash('err', `There’s already someone named ${name}. If that’s you, sign in with your PIN (or ask the family admin for one). If not, add your last name or initial.`);
    return res.redirect('/#register');
  }
  const p = await db.one('INSERT INTO people (name, generation, pin_hash) VALUES ($1,$2,$3) RETURNING id',
    [name, gen, await bcrypt.hash(req.body.pin, 10)]);
  req.session.personId = p.id;
  delete req.session.adminId;
  req.flash('ok', `Welcome, ${name}! You’re signed in. Now pick a masechta, or a few blatt or perakim.`);
  res.redirect('/learn');
}));

app.post('/switch', (req, res) => { delete req.session.personId; delete req.session.adminId; res.redirect('/'); });

// Admin: pick and mark for someone else, without their PIN.
app.post('/admin/people/:id/act', requirePerson, requireAdmin, wrap(async (req, res) => {
  const p = await db.one('SELECT id, name FROM people WHERE id = $1', [req.params.id]);
  if (!p) return res.redirect('/admin');
  if (p.id === req.me.id) return res.redirect('/plan');
  req.session.adminId = req.me.id;
  req.session.personId = p.id;
  req.flash('ok', `You're now picking for ${p.name}. Everything you take or mark goes on ${p.name}'s plan.`);
  res.redirect('/learn');
}));
app.post('/admin/return', (req, res) => {
  if (req.session.adminId) { req.session.personId = req.session.adminId; delete req.session.adminId; }
  res.redirect('/admin');
});

// ---------- Learn: pick a whole masechta or some units ----------
app.get('/learn', requirePerson, wrap(async (req, res) => {
  const t = TRACKS[req.query.track] || TRACKS.g;
  let s = parseInt(req.query.s, 10); if (!(s >= 0 && s < t.sedarim.length)) s = t.key === 'g' ? 1 : 0;
  const seder = t.sedarim[s];
  const x = (req.query.m && t.byKey[req.query.m] && t.byKey[req.query.m].seder === s) ? t.byKey[req.query.m] : seder.masechtos[0];
  const round = await roundFor(t);

  const counts = await db.many('SELECT masechta, count(*)::int AS n FROM claims WHERE track = $1 AND round = $2 GROUP BY masechta', [t.key, round]);
  const takenCount = Object.fromEntries(counts.map((c) => [c.masechta, c.n]));
  const claimed = await db.many(`SELECT c.unit, c.person_id, p.name FROM claims c JOIN people p ON p.id = c.person_id
    WHERE c.track = $1 AND c.masechta = $2 AND c.round = $3`, [t.key, x.key, round]);
  const owner = Object.fromEntries(claimed.map((c) => [c.unit, c]));
  const units = [];
  for (let u = x.first; u <= x.last; u++) units.push({ n: u, label: hebNum(u), owner: owner[u] || null });
  const free = units.filter((u) => !u.owner).length;
  const finished = await finishedRounds(t);
  res.render('learn', { t, tracks: TRACKS, s, seder, x, units, free, takenCount, round, finished, labelOf });
}));

app.post('/claim', requirePerson, wrap(async (req, res) => {
  const t = TRACKS[req.body.track]; const x = t && t.byKey[req.body.masechta];
  if (!x) return res.redirect('/learn');
  const round = await roundFor(t);
  const back = `/learn?track=${t.key}&s=${x.seder}&m=${x.key}`;
  if (req.body.round && parseInt(req.body.round, 10) !== round) {
    req.flash('err', `Round ${round} of ${t.name} just opened, so the page was updated. Pick again from here.`);
    return res.redirect(back);
  }
  let wanted = [];
  if (req.body.mode === 'whole') {
    const taken = new Set((await db.many('SELECT unit FROM claims WHERE track = $1 AND masechta = $2 AND round = $3',
      [t.key, x.key, round])).map((r) => r.unit));
    for (let u = x.first; u <= x.last; u++) if (!taken.has(u)) wanted.push(u);
  } else {
    const raw = [].concat(req.body.units || []);
    wanted = [...new Set(raw.map((v) => parseInt(v, 10)).filter((u) => u >= x.first && u <= x.last))];
  }
  if (!wanted.length) {
    req.flash('err', req.body.mode === 'whole' ? 'Everything here is already taken.' : `Tap at least one ${t.one} first.`);
    return res.redirect(back);
  }
  const r = await db.pool.query(`INSERT INTO claims (track, masechta, unit, person_id, round)
    SELECT $1, $2, u, $3, $5 FROM unnest($4::int[]) AS u ON CONFLICT DO NOTHING`, [t.key, x.key, req.me.id, wanted, round]);
  const label = labelOf(t, x);
  const got = r.rowCount;
  if (got === 0) req.flash('err', 'Someone else already took those. Pick others.');
  else if (got < wanted.length) req.flash('ok', `Added ${got} ${got === 1 ? t.one : t.many} of ${label}. ${wanted.length - got} were just taken by someone else.`);
  else if (req.body.mode === 'whole') req.flash('ok', got === x.count ? `You took all of ${label}. Hatzlacha!` : `You took the remaining ${got} ${got === 1 ? t.one : t.many} of ${label}. Hatzlacha!`);
  else req.flash('ok', `Added ${got} ${got === 1 ? t.one : t.many} of ${label} to your plan.`);
  if ((await roundFor(t)) > round) req.flash('ok', `That finished taking all of ${t.name}! Round ${round + 1} is now open.`);
  res.redirect(back);
}));

// ---------- My plan ----------
const TRACK_ORDER = { g: 0, m: 1, t: 2 };
app.get('/plan', requirePerson, wrap(async (req, res) => {
  const rows = await db.many(`SELECT track, masechta, unit, round, learned_at FROM claims WHERE person_id = $1 ORDER BY track, masechta, round, unit`, [req.me.id]);
  const groups = [];
  const idx = {};
  for (const r of rows) {
    const t = TRACKS[r.track]; const x = t && t.byKey[r.masechta]; if (!x) continue;
    const k = r.track + ':' + r.masechta + ':' + r.round;
    if (!idx[k]) {
      idx[k] = { t, x, round: r.round, label: labelOf(t, x) + (r.round > 1 ? ` · Round ${r.round}` : ''), units: [] };
      groups.push(idx[k]);
    }
    idx[k].units.push({ n: r.unit, label: hebNum(r.unit), learned: !!r.learned_at, url: sefariaUrl(r.track, x, r.unit) });
  }
  // Gemara, then Mishnayos, then Tehillim; each in its own order
  groups.sort((a, b) => (TRACK_ORDER[a.t.key] - TRACK_ORDER[b.t.key]) || a.x.seder - b.x.seder
    || a.t.sedarim[a.x.seder].masechtos.indexOf(a.x) - b.t.sedarim[b.x.seder].masechtos.indexOf(b.x) || a.round - b.round);
  for (const g of groups) {
    g.done = g.units.filter((u) => u.learned).length;
    g.whole = g.units.length === g.x.count;
    g.range = ranges(g.units.map((u) => u.n));
  }
  let next = null;
  for (const g of groups) { const u = g.units.find((v) => !v.learned); if (u) { next = { g, u }; break; } }
  res.render('plan', { groups, next });
}));

app.post('/learned', requirePerson, wrap(async (req, res) => {
  const t = TRACKS[req.body.track];
  if (t) {
    await db.pool.query(`UPDATE claims SET learned_at = ${req.body.learned === '1' ? 'now()' : 'NULL'}
      WHERE track = $1 AND masechta = $2 AND unit = $3 AND person_id = $4 AND round = $5`,
    [t.key, req.body.masechta, parseInt(req.body.unit, 10), req.me.id, parseInt(req.body.round, 10) || 1]);
  }
  res.redirect('/plan' + (req.body.anchor ? '#' + encodeURIComponent(req.body.anchor) : ''));
}));

app.post('/release', requirePerson, wrap(async (req, res) => {
  const t = TRACKS[req.body.track];
  if (t) {
    const params = [t.key, req.body.masechta, req.me.id, parseInt(req.body.round, 10) || 1];
    let sql = 'DELETE FROM claims WHERE track = $1 AND masechta = $2 AND person_id = $3 AND round = $4 AND learned_at IS NULL';
    if (req.body.unit) { sql += ' AND unit = $5'; params.push(parseInt(req.body.unit, 10)); }
    const r = await db.pool.query(sql, params);
    req.flash('ok', r.rowCount ? `Gave back ${r.rowCount} so someone else can take ${r.rowCount === 1 ? 'it' : 'them'}. (Anything you already finished stays yours.)` : 'Nothing to give back. Finished ones stay yours.');
  }
  res.redirect('/plan');
}));

// ---------- Family siyum board ----------
// The countdown rings follow the oldest round that isn't fully learned yet (round 1 until it's done).
async function trackTotals() {
  const out = {};
  for (const t of Object.values(TRACKS)) {
    const stats = await roundStats(t);
    let r = 1;
    for (const st of stats) { if (st.round === r && st.learned >= t.total) r++; else if (st.round > r) break; }
    const cur = stats.find((v) => v.round === r) || { taken: 0, learned: 0 };
    out[t.key] = { total: t.total, taken: cur.taken, learned: cur.learned, round: r };
  }
  return out;
}

app.get('/board', wrap(async (req, res) => {
  const rows = await db.many(`SELECT track, masechta, round, count(*)::int AS taken, count(learned_at)::int AS learned
    FROM claims GROUP BY track, masechta, round`);
  const boards = [];
  for (const t of Object.values(TRACKS)) {
    const stats = await roundStats(t);
    const open = openRoundFrom(t, stats);
    const last = Math.max(open, ...stats.map((v) => v.round));
    // Tehillim shows one row per sefer; Shas and Mishnayos one row per seder.
    const groups = t.key === 't'
      ? t.sedarim[0].masechtos.map((x) => ({ name: x.name, heb: x.heb, total: x.count, list: [x], range: `${x.first}–${x.last}` }))
      : t.sedarim.map((sd) => ({ name: sd.name, heb: sd.heb, total: sd.total, list: sd.masechtos }));
    const rounds = [];
    for (let r = 1; r <= last; r++) {
      const sedarim = groups.map((g) => {
        let taken = 0, learned = 0;
        for (const x of g.list) {
          const v = rows.find((q) => q.track === t.key && q.masechta === x.key && q.round === r);
          if (v) { taken += v.taken; learned += v.learned; }
        }
        return { name: g.name, heb: g.heb, total: g.total, range: g.range, taken, learned };
      });
      const taken = sedarim.reduce((a2, x) => a2 + x.taken, 0);
      const learned = sedarim.reduce((a2, x) => a2 + x.learned, 0);
      const status = learned >= t.total ? 'finished' : taken >= t.total ? 'taken' : 'open';
      rounds.push({ n: r, sedarim, taken, learned, status, isOpen: r === open });
    }
    boards.push({ t, rounds, total: t.total, open, finished: rounds.filter((x) => x.status === 'finished').length });
  }
  const people = await db.many('SELECT id, name, generation FROM people ORDER BY created_at, id');
  const sums = await summaries();
  const totals = await trackTotals();
  res.render('board', { boards, people, sums, generations: GENERATIONS, countdown: { totals } });
}));

// ---------- Admin ----------
app.get('/admin', requirePerson, requireAdmin, wrap(async (req, res) => {
  const people = await db.many(`SELECT p.id, p.name, p.generation, p.is_admin, (p.pin_hash IS NOT NULL) AS has_pin, count(c.unit)::int AS units
    FROM people p LEFT JOIN claims c ON c.person_id = p.id GROUP BY p.id ORDER BY p.created_at, p.id`);
  res.render('admin', { people, generations: GENERATIONS });
}));
app.post('/admin/people', requirePerson, requireAdmin, wrap(async (req, res) => {
  const name = cleanName(req.body.name);
  const gen = GENERATIONS.includes(req.body.generation) ? req.body.generation : GENERATIONS[1];
  const pin = String(req.body.pin || '').trim();
  if (!name) { req.flash('err', 'Enter a name.'); return res.redirect('/admin'); }
  if (pin && !validPin(pin)) { req.flash('err', 'A PIN must be 4 digits, or leave it empty to add them without one.'); return res.redirect('/admin'); }
  await db.pool.query('INSERT INTO people (name, generation, pin_hash, is_admin) VALUES ($1,$2,$3,$4)',
    [name, gen, pin ? await bcrypt.hash(pin, 10) : null, req.body.is_admin === '1']);
  req.flash('ok', pin ? `Added ${name}. Their PIN is ${pin} — tell them privately.`
    : `Added ${name} without a PIN. You can pick for them now; set a PIN whenever they want to sign in themselves.`);
  res.redirect('/admin');
}));
app.post('/admin/people/:id/pin', requirePerson, requireAdmin, wrap(async (req, res) => {
  if (!validPin(req.body.pin)) { req.flash('err', 'The PIN must be 4 digits.'); return res.redirect('/admin'); }
  const p = await db.one('UPDATE people SET pin_hash = $1 WHERE id = $2 RETURNING name', [await bcrypt.hash(req.body.pin, 10), req.params.id]);
  if (p) req.flash('ok', `${p.name}'s new PIN is ${req.body.pin}.`);
  res.redirect('/admin');
}));
app.post('/admin/people/:id/edit', requirePerson, requireAdmin, wrap(async (req, res) => {
  const name = cleanName(req.body.name);
  const gen = GENERATIONS.includes(req.body.generation) ? req.body.generation : null;
  if (name && gen) await db.pool.query('UPDATE people SET name = $1, generation = $2 WHERE id = $3', [name, gen, req.params.id]);
  res.redirect('/admin');
}));
app.post('/admin/people/:id/admin', requirePerson, requireAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.me.id) { req.flash('err', 'You can’t remove your own admin access.'); return res.redirect('/admin'); }
  await db.pool.query('UPDATE people SET is_admin = NOT is_admin WHERE id = $1', [id]);
  res.redirect('/admin');
}));
app.post('/admin/people/:id/delete', requirePerson, requireAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.me.id) { req.flash('err', 'You can’t remove yourself.'); return res.redirect('/admin'); }
  const p = await db.one('DELETE FROM people WHERE id = $1 RETURNING name', [id]);
  if (p) req.flash('ok', `Removed ${p.name}. Everything they had taken is open again.`);
  res.redirect('/admin');
}));

app.use((req, res) => res.status(404).send('Page not found. <a href="/">Go home</a>'));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).send('Something went wrong. Go back and try again.');
});

db.migrate()
  .then(() => app.listen(PORT, () => console.log(`Kramer Family Shas on :${PORT}`)))
  .catch((e) => { console.error('Database setup failed:', e); process.exit(1); });

module.exports = app;
