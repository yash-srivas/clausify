const path = require('path');
const os = require('node:os');
const testing = process.env.NODE_ENV === 'test';
if (!testing) require('dotenv').config({ path: path.join(__dirname, '../../.env') });

function isolatedTestDatabase(value) {
  if (!value) return null;
  const target = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || target.search || !/^\/[a-z][a-z0-9_]*_test$/.test(target.pathname)) {
    throw new Error('CLAUSIFY_TEST_DATABASE_URL must name a dedicated PostgreSQL database ending in _test');
  }
  return value;
}

const config = {
  port: parseInt(process.env.PORT, 10) || 3000,
  databaseUrl: testing ? isolatedTestDatabase(process.env.CLAUSIFY_TEST_DATABASE_URL)
    : process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/legal_risk_analyzer',
  jwtSecret: process.env.JWT_SECRET || 'dev-jwt-super-secret-key-must-be-long-and-random-12345',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
  aiServiceUrl: process.env.AI_SERVICE_URL || 'http://localhost:8000',
  internalApiKey: process.env.INTERNAL_API_KEY || 'dev-internal-secret-key-32chars-min!',
  corsOrigin: process.env.CORS_ORIGIN || 'http://localhost:3000',
  uploadDir: testing ? path.join(os.tmpdir(), 'clausify-jest-uploads') : process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads'),
  maxUploadMb: parseInt(process.env.MAX_UPLOAD_MB, 10) || 20,
};

if (process.env.NODE_ENV === 'production') {
  if (!process.env.JWT_SECRET || config.jwtSecret.startsWith('dev-')) {
    console.warn('[SECURITY WARNING] Default JWT_SECRET is in use in production! Set a strong JWT_SECRET env var.');
  }
  if (!process.env.INTERNAL_API_KEY || config.internalApiKey.startsWith('dev-')) {
    console.warn('[SECURITY WARNING] Default INTERNAL_API_KEY is in use in production! Set a strong INTERNAL_API_KEY env var.');
  }
}

module.exports = config;

