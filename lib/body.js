'use strict';

const express = require('express');

// JSON bodies are capped at 3 MB, except the two requests that carry a whole set of source files (saving
// the workspace, pushing to GitHub), which may be as large as the per-user storage limit (20 MB).
const small = express.json({ limit: '3mb' });
const big = express.json({ limit: '24mb' });
const BIG_PATHS = new Set(['/api/workspace', '/api/github/export']);

function jsonBody(req, res, next) {
  const path = req.originalUrl.split('?')[0];
  return (BIG_PATHS.has(path) ? big : small)(req, res, next);
}

module.exports = { jsonBody };
