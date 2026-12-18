const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const fs = require('fs');
const path = require('path');
const rateLimit = require('express-rate-limit');
const config = require('./config/env');
const { auditMiddleware } = require('./middleware/audit');
const errorHandler = require('./middleware/errorHandler');

const authRoutes = require('./routes/auth.routes');
const contractsRoutes = require('./routes/contracts.routes');
const findingsRoutes = require('./routes/findings.routes');
const templatesRoutes = require('./routes/templates.routes');
const adminRoutes = require('./routes/admin.routes');
const signingRoutes = require('./routes/signing.routes');
const verifyRoutes = require('./routes/verify.routes');

const app = express();

// Security Headers (CSP enabled globally; associate/review.html applies an even stricter sha384 CSP)
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "https://cdn.jsdelivr.net", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
        workerSrc: ["'self'", "blob:"],
      },
    },
  })
);

// CORS Allow-List
const localOrigins = [
  `http://localhost:${config.port}`,
  `http://127.0.0.1:${config.port}`,
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];
const allowedOrigins = Array.from(
  new Set(config.corsOrigin === '*' ? localOrigins : [config.corsOrigin, ...localOrigins])
);

app.use(
  cors({
    origin: config.corsOrigin === '*' ? true : allowedOrigins,
    credentials: true,
  })
);

// HTTP Request Logger
if (process.env.NODE_ENV !== 'test') {
  app.use(morgan('dev'));
}

// Body Parsers (1MB limit for JSON/urlencoded; file uploads use Multer with 20MB limit)
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// Block TRACE/TRACK methods (Cross-Site Tracing protection)
app.use((req, res, next) => {
  if (req.method === 'TRACE' || req.method === 'TRACK') {
    return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'HTTP method not allowed' } });
  }
  next();
});

// Prototype Pollution & Null-Byte Guard on API inputs
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function containsDangerousPayload(value, depth = 0) {
  if (depth > 10 || value === null || value === undefined) return false;
  if (typeof value === 'string') return value.includes('\0');
  if (Array.isArray(value)) return value.some((item) => containsDangerousPayload(item, depth + 1));
  if (typeof value === 'object') {
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_KEYS.has(key) || containsDangerousPayload(value[key], depth + 1)) return true;
    }
  }
  return false;
}

app.use('/api', (req, res, next) => {
  if (containsDangerousPayload(req.body) || containsDangerousPayload(req.query)) {
    return res.status(400).json({
      error: {
        code: 'INVALID_INPUT',
        message: 'Request contains forbidden prototype keys or null bytes',
      },
    });
  }
  next();
});

// CSRF / Origin validation for state-changing API requests
app.use('/api', (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    return next();
  }
  const origin = req.headers.origin;
  if (origin && !allowedOrigins.includes(origin)) {
    return res.status(403).json({
      error: {
        code: 'CSRF_ORIGIN_MISMATCH',
        message: `Cross-origin state-changing request from '${origin}' was blocked`,
      },
    });
  }
  next();
});

// Rate Limiter (active in dev/demo & prod, skipped only in unit tests)
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  message: {
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many requests from this IP, please try again later',
    },
  },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  skipSuccessfulRequests: true,
  skip: () => process.env.NODE_ENV === 'test',
  message: {
    error: {
      code: 'TOO_MANY_REQUESTS',
      message: 'Too many authentication attempts, please try again later',
    },
  },
});

app.use('/api', apiLimiter);
app.use('/api/auth/login', authLimiter);

// Audit middleware on API routes
app.use('/api', auditMiddleware);

// Serve Frontend statically with no-cache headers in development so browser immediately receives updates
const localFrontendDir = path.join(__dirname, '../../frontend');
const dockerFrontendDir = path.join(__dirname, '../frontend');
const frontendDir = process.env.FRONTEND_DIR || (fs.existsSync(localFrontendDir) ? localFrontendDir : dockerFrontendDir);
const reviewPath = path.join(frontendDir, 'associate', 'review.html');
app.use(
  express.static(frontendDir, {
    etag: false,
    maxAge: 0,
    setHeaders: (res, filePath) => {
      if (path.normalize(filePath).toLowerCase() === reviewPath.toLowerCase()) {
        res.setHeader('Content-Security-Policy', [
          "default-src 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'",
          "script-src 'self' 'sha384-WyOxWvTyr1QaMPfiPJSv76iReVthorl5uWlFtZPyK0IEB0hGzo9y5Bp9mYanr8Bu'",
          "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com", "font-src 'self' https://cdn.jsdelivr.net https://fonts.gstatic.com",
          "img-src 'self' data: blob:", "worker-src 'self' blob:",
        ].join('; '));
      }
      if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.setHeader('Surrogate-Control', 'no-store');
      }
    },
  })
);

// Clean route for Security Test Dashboard
app.get('/security-test', (req, res) => {
  res.sendFile(path.join(frontendDir, 'security-test.html'));
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/contracts', contractsRoutes);
app.use('/api/findings', findingsRoutes);
app.use('/api/templates', templatesRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/signing', signingRoutes);
app.use('/api/verify', verifyRoutes);

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    service: 'backend',
    timestamp: new Date().toISOString(),
  });
});

// 404 Handler for undefined API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: `Endpoint ${req.method} ${req.originalUrl} not found`,
    },
  });
});

// Central Error Handler
app.use(errorHandler);

module.exports = app;
