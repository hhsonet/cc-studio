'use strict';

/*
 * Access tokens that let a teacher's own Claude work with their exams through /mcp (lib/mcp.js). A token is shown once;
 * only its SHA-256 is kept. It does nothing on any other address, and only while its owner is still a teacher.
 * A read-only token changes nothing. Making one asks for the password again, so that a browser left signed in is not
 * enough to get a token that outlives the sign-in.
 */

const crypto = require('node:crypto');
const express = require('express');
const { jsonBody } = require('./body');
const { createGuards, csrfGuard, createLimiter, verifyPassword, NO_PASSWORD } = require('./auth');

const PREFIX = 'ccs_';
const TOKEN_DAYS = 90;
const MAX_TOKENS = 5;
const TOKEN_ROLES = ['teacher', 'superadmin'];
const FRESH_SIGN_IN_MIN = 10; // an account with no password (GitHub sign-in) must have signed in this recently

const hash = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** The teacher this token belongs to ({ id, role, tokenId, readOnly }), or null. */
async function userForToken(db, token) {
  if (typeof token !== 'string' || !token.startsWith(PREFIX) || token.length > 100) return null;
  const { rows } = await db.query(
    `UPDATE api_tokens t SET last_used_at = now() FROM users u
     WHERE t.token_hash = $1 AND t.expires_at > now() AND u.id = t.user_id AND u.role = ANY($2::text[]) AND NOT u.guest
     RETURNING u.id, u.role, t.id AS "tokenId", t.read_only AS "readOnly"`, [hash(token), TOKEN_ROLES]);
  return rows[0] || null;
}

/** Ends every token of a person, for when their password is changed or reset. */
const revokeTokens = (db, userId) => db.query('DELETE FROM api_tokens WHERE user_id = $1', [userId]);

/** /api/tokens: list, create and revoke my own, from the profile page. */
function createTokenRouter({ db, logger = console }) {
  const router = express.Router();
  router.use(jsonBody);
  router.use(csrfGuard);
  const { wrap, requireRole } = createGuards(db);
  router.use(requireRole(...TOKEN_ROLES));
  router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const attempts = createLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
  /** Why this person may not make a token just now, or null when they have shown it is them. */
  async function unproven(req) {
    const { rows } = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (rows[0].password_hash === NO_PASSWORD) {
      const fresh = await db.query('SELECT 1 FROM sessions WHERE token_hash = $1 AND created_at > now() - make_interval(mins => $2)', [req.user.session_hash, FRESH_SIGN_IN_MIN]);
      return fresh.rowCount ? null : { status: 403, error: `Log out and sign in again, then create the token within ${FRESH_SIGN_IN_MIN} minutes.` };
    }
    if (!attempts.take(String(req.user.id))) return { status: 429, error: 'Too many attempts. Try again later.' };
    const given = req.body && req.body.password;
    if (typeof given !== 'string' || !given || given.length > 200) return { status: 403, error: 'Enter your password to create a token.' };
    if (!(await verifyPassword(given, rows[0].password_hash))) return { status: 403, error: 'That password is wrong.' };
    attempts.reset(String(req.user.id));
    return null;
  }

  router.get('/', wrap(async (req, res) => {
    const { rows } = await db.query(
      `SELECT id, name, read_only AS "readOnly", created_at AS "createdAt", last_used_at AS "lastUsedAt", expires_at AS "expiresAt"
       FROM api_tokens WHERE user_id = $1 AND expires_at > now() ORDER BY id`, [req.user.id]);
    res.json({ tokens: rows, max: MAX_TOKENS });
  }));

  router.post('/', wrap(async (req, res) => {
    const no = await unproven(req);
    if (no) return res.status(no.status).json({ error: no.error });
    const readOnly = Boolean(req.body && req.body.readOnly);
    const name = (typeof (req.body && req.body.name) === 'string' ? req.body.name.replace(/\s+/g, ' ').trim() : '').slice(0, 60) || 'Claude';
    await db.query('DELETE FROM api_tokens WHERE user_id = $1 AND expires_at <= now()', [req.user.id]);
    const { rows: have } = await db.query('SELECT count(*)::int AS n FROM api_tokens WHERE user_id = $1', [req.user.id]);
    if (have[0].n >= MAX_TOKENS) return res.status(409).json({ error: `You already have ${MAX_TOKENS} tokens. Revoke one first.` });
    const token = PREFIX + crypto.randomBytes(32).toString('base64url');
    const { rows } = await db.query(
      'INSERT INTO api_tokens (user_id, token_hash, name, read_only, expires_at) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5)) RETURNING id, expires_at AS "expiresAt"',
      [req.user.id, hash(token), name, readOnly, TOKEN_DAYS]);
    res.status(201).json({ token, id: rows[0].id, name, readOnly, expiresAt: rows[0].expiresAt });
  }));

  router.delete('/:id', wrap(async (req, res) => {
    if (!/^\d{1,15}$/.test(req.params.id)) return res.status(400).json({ error: 'Bad token id.' });
    const r = await db.query('DELETE FROM api_tokens WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'No such token.' });
    res.json({ ok: true });
  }));

  // eslint-disable-next-line no-unused-vars
  router.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    logger.error('Token route error:', err);
    return res.status(500).json({ error: 'Something went wrong.' });
  });
  return router;
}

module.exports = { createTokenRouter, userForToken, revokeTokens, TOKEN_DAYS, MAX_TOKENS };
