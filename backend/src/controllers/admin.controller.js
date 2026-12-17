const bcrypt = require('bcryptjs');
const db = require('../config/db');
const aiClient = require('../services/aiClient');

// List Users
async function getUsers(req, res, next) {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
    const offset = (page - 1) * limit;
    const { role, is_active } = req.query;

    let queryText = 'SELECT id, organization_id, name, email, role, is_active, created_at, last_login_at FROM users WHERE 1=1';
    const params = [];

    // Tenant isolation: scope to admin's organization
    if (req.user.organization_id) {
      params.push(req.user.organization_id);
      queryText += ` AND organization_id = $${params.length}`;
    }

    if (role) {
      params.push(role);
      queryText += ` AND role = $${params.length}`;
    }

    if (is_active !== undefined) {
      params.push(is_active === 'true');
      queryText += ` AND is_active = $${params.length}`;
    }

    const countResult = await db.query(
      `SELECT count(*) FROM (${queryText}) AS total_count`,
      params
    );
    const total = parseInt(countResult.rows[0].count, 10);

    params.push(limit, offset);
    queryText += ` ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;

    const result = await db.query(queryText, params);

    return res.status(200).json({
      users: result.rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    next(err);
  }
}

// Create User
async function createUser(req, res, next) {
  const { name, email, password, role } = req.body;
  try {
    const existing = await db.query('SELECT id FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    if (existing.rows.length > 0) {
      return res.status(409).json({
        error: {
          code: 'EMAIL_ALREADY_EXISTS',
          message: 'A user with this email address already exists',
        },
      });
    }

    const passwordHash = bcrypt.hashSync(password, 12);
    const orgId = req.user.organization_id || null;
    const result = await db.query(
      `INSERT INTO users (organization_id, name, email, password_hash, role, is_active)
       VALUES ($1, $2, $3, $4, $5, true)
       RETURNING id, organization_id, name, email, role, is_active, created_at`,
      [orgId, name.trim(), email.toLowerCase().trim(), passwordHash, role]
    );

    res.locals.entityId = result.rows[0].id;
    return res.status(201).json({
      user: result.rows[0],
    });
  } catch (err) {
    next(err);
  }
}

// Update User details
async function updateUser(req, res, next) {
  const { id } = req.params;
  const { name, email, role } = req.body;

  try {
    const existing = await db.query('SELECT id, organization_id FROM users WHERE id = $1', [id]);
    if (existing.rows.length === 0 || (req.user.organization_id && existing.rows[0].organization_id !== req.user.organization_id)) {
      return res.status(404).json({
        error: {
          code: 'USER_NOT_FOUND',
          message: 'User not found',
        },
      });
    }

    // Check email uniqueness if email updated
    if (email) {
      const emailCheck = await db.query('SELECT id FROM users WHERE email = $1 AND id != $2', [
        email.toLowerCase().trim(),
        id,
      ]);
      if (emailCheck.rows.length > 0) {
        return res.status(409).json({
          error: {
            code: 'EMAIL_ALREADY_EXISTS',
            message: 'Email address already in use by another user',
          },
        });
      }
    }

    const result = await db.query(
      `UPDATE users
       SET name = COALESCE($1, name),
           email = COALESCE($2, email),
           role = COALESCE($3, role)
       WHERE id = $4
       RETURNING id, organization_id, name, email, role, is_active, created_at, last_login_at`,
      [name ? name.trim() : null, email ? email.toLowerCase().trim() : null, role || null, id]
    );

    res.locals.entityId = id;
    return res.status(200).json({
      user: result.rows[0],
    });
  } catch (err) {
    next(err);
  }
}

// Toggle active status (deactivate/reactivate)
async function setUserStatus(req, res, next) {
  const { id } = req.params;
  const { is_active } = req.body;

  try {
    const existing = await db.query('SELECT id, organization_id FROM users WHERE id = $1', [id]);
    if (existing.rows.length === 0 || (req.user.organization_id && existing.rows[0].organization_id !== req.user.organization_id)) {
      return res.status(404).json({
        error: {
          code: 'USER_NOT_FOUND',
          message: 'User not found',
        },
      });
    }

    const result = await db.query(
      `UPDATE users
       SET is_active = $1
       WHERE id = $2
       RETURNING id, organization_id, name, email, role, is_active`,
      [Boolean(is_active), id]
    );

    res.locals.entityId = id;
    return res.status(200).json({
      user: result.rows[0],
    });
  } catch (err) {
    next(err);
  }
}

// Reset Password
async function resetPassword(req, res, next) {
  const { id } = req.params;
  const { password } = req.body;

  try {
    const existing = await db.query('SELECT id, organization_id FROM users WHERE id = $1', [id]);
    if (existing.rows.length === 0 || (req.user.organization_id && existing.rows[0].organization_id !== req.user.organization_id)) {
      return res.status(404).json({
        error: {
          code: 'USER_NOT_FOUND',
          message: 'User not found',
        },
      });
    }

    const passwordHash = bcrypt.hashSync(password, 12);
    const result = await db.query(
      'UPDATE users SET password_hash = $1 WHERE id = $2 RETURNING id, email',
      [passwordHash, id]
    );

    res.locals.entityId = id;
    return res.status(200).json({
      message: 'Password reset successfully',
      user: {
        id: result.rows[0].id,
        email: result.rows[0].email,
      },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/admin/analytics (KPIs + Chart.js aggregates)
async function getAnalytics(req, res, next) {
  try {
    const orgId = req.user.organization_id;
    const orgFilter = orgId ? 'AND organization_id = $1' : '';
    const orgWhere = orgId ? 'WHERE organization_id = $1' : '';
    const params = orgId ? [orgId] : [];

    // 1. Processed count
    const processedRes = await db.query(
      `SELECT count(*) FROM contracts WHERE status IN ('analyzed', 'in_review', 'escalated', 'approved', 'rejected') ${orgFilter}`,
      params
    );
    const contractsProcessed = parseInt(processedRes.rows[0].count, 10);

    // 2. Average risk score
    const avgScoreRes = await db.query(
      `SELECT round(avg(overall_risk_score)::numeric, 1) FROM contracts WHERE overall_risk_score IS NOT NULL ${orgFilter}`,
      params
    );
    const avgRiskScore = parseFloat(avgScoreRes.rows[0].round) || 0;

    // 3. Status breakdown
    const statusRes = await db.query(
      `SELECT status, count(*) AS count FROM contracts ${orgWhere} GROUP BY status`,
      params
    );
    const statusBreakdown = statusRes.rows.reduce((acc, row) => {
      acc[row.status] = parseInt(row.count, 10);
      return acc;
    }, {});

    // 4. Top flagged clause types
    const clauseRes = await db.query(
      `SELECT f.clause_type,
              count(*) AS flag_count,
              count(CASE WHEN f.risk_level = 'HIGH' THEN 1 END) AS high_count,
              count(CASE WHEN f.risk_level = 'MEDIUM' THEN 1 END) AS medium_count,
              count(CASE WHEN f.risk_level = 'LOW' THEN 1 END) AS low_count
       FROM findings f
       JOIN contracts c ON f.contract_id = c.id
       ${orgId ? 'WHERE c.organization_id = $1' : ''}
       GROUP BY f.clause_type
       ORDER BY count(*) DESC
       LIMIT 6`,
      params
    );

    // 5. API token usage
    const apiRes = await db.query(
      `SELECT service,
              coalesce(sum(tokens_in), 0) AS tokens_in,
              coalesce(sum(tokens_out), 0) AS tokens_out,
              count(*) AS call_count
       FROM api_usage
       GROUP BY service`
    );

    // 6. Contracts per day (timeline for Chart.js)
    const perDayRes = await db.query(
      `SELECT to_char(created_at, 'YYYY-MM-DD') AS day, count(*) AS count
       FROM contracts
       ${orgWhere}
       GROUP BY to_char(created_at, 'YYYY-MM-DD')
       ORDER BY day ASC
       LIMIT 14`,
      params
    );

    return res.status(200).json({
      contracts_processed: contractsProcessed,
      avg_risk_score: avgRiskScore,
      status_breakdown: statusBreakdown,
      top_flagged_clause_types: clauseRes.rows,
      api_usage: apiRes.rows,
      contracts_per_day: perDayRes.rows,
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/admin/audit-logs
async function getAuditLogs(req, res, next) {
  try {
    const page = parseInt(req.query.page, 10) || 1;
    const limit = Math.min(parseInt(req.query.limit, 10) || 25, 100);
    const offset = (page - 1) * limit;
    const { user_id, action, entity } = req.query;

    let queryText = `
      SELECT a.*, u.name AS user_name, u.email AS user_email, u.role AS user_role
      FROM audit_logs a
      LEFT JOIN users u ON a.user_id = u.id
      WHERE 1=1
    `;
    const params = [];

    // Tenant isolation: scope to admin's organization
    if (req.user.organization_id) {
      params.push(req.user.organization_id);
      queryText += ` AND a.organization_id = $${params.length}`;
    }

    if (user_id) {
      params.push(user_id);
      queryText += ` AND a.user_id = $${params.length}`;
    }

    if (action) {
      params.push(`%${action}%`);
      queryText += ` AND a.action ILIKE $${params.length}`;
    }

    if (entity) {
      params.push(entity);
      queryText += ` AND a.entity = $${params.length}`;
    }

    const countRes = await db.query(
      `SELECT count(*) FROM (${queryText}) AS total_count`,
      params
    );
    const total = parseInt(countRes.rows[0].count, 10);

    params.push(limit, offset);
    queryText += ` ORDER BY a.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`;

    const result = await db.query(queryText, params);

    return res.status(200).json({
      audit_logs: result.rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    next(err);
  }
}

// GET /api/admin/health (Backend, DB, AI Service health check)
async function getHealth(req, res, next) {
  let dbStatus = 'disconnected';
  let aiServiceStatus = 'unavailable';

  try {
    await db.query('SELECT 1');
    dbStatus = 'connected';
  } catch (e) {
    dbStatus = 'error';
  }

  try {
    const aiHealth = await aiClient.checkHealth();
    aiServiceStatus = aiHealth.status || 'healthy';
  } catch (e) {
    aiServiceStatus = 'unreachable';
  }

  const isHealthy = dbStatus === 'connected';

  return res.status(isHealthy ? 200 : 503).json({
    status: isHealthy && aiServiceStatus === 'healthy' ? 'healthy' : 'degraded',
    backend: 'connected',
    database: dbStatus,
    ai_service: aiServiceStatus,
    timestamp: new Date().toISOString(),
  });
}

// GET /api/admin/demo-data/summary
async function getDemoDataSummary(req, res, next) {
  try {
    const orgId = req.user.organization_id;
    const [contractsRes, demoRes, findingsRes, templatesRes, usersRes, tokensRes, auditRes] = await Promise.all([
      db.query('SELECT COUNT(*)::int AS count FROM contracts WHERE organization_id = $1', [orgId]),
      db.query("SELECT COUNT(*)::int AS count FROM contracts WHERE organization_id = $1 AND analysis_context->>'demo_seed' = 'true'", [orgId]),
      db.query('SELECT COUNT(*)::int AS count FROM findings f JOIN contracts c ON c.id = f.contract_id WHERE c.organization_id = $1', [orgId]),
      db.query('SELECT COUNT(*)::int AS count FROM templates WHERE organization_id = $1 OR organization_id IS NULL', [orgId]),
      db.query('SELECT COUNT(*)::int AS count FROM users WHERE organization_id = $1', [orgId]),
      db.query('SELECT COALESCE(SUM(tokens_in + tokens_out), 0)::bigint AS tokens FROM api_usage u LEFT JOIN contracts c ON c.id = u.contract_id WHERE c.organization_id = $1 OR u.contract_id IS NULL', [orgId]),
      db.query('SELECT COUNT(*)::int AS count FROM audit_logs WHERE organization_id = $1', [orgId]),
    ]);

    return res.json({
      contracts: contractsRes.rows[0].count,
      demo_contracts: demoRes.rows[0].count,
      findings: findingsRes.rows[0].count,
      templates: templatesRes.rows[0].count,
      users: usersRes.rows[0].count,
      total_tokens: Number(tokensRes.rows[0].tokens || 0),
      audit_logs: auditRes.rows[0].count,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/admin/demo-data/seed
async function seedDemoData(req, res, next) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const config = require('../config/env');

  try {
    const orgId = req.user.organization_id;
    const existingDemo = await db.query(
      "SELECT COUNT(*)::int AS count FROM contracts WHERE organization_id = $1 AND analysis_context->>'demo_seed' = 'true'",
      [orgId]
    );
    const batchNum = Math.floor(existingDemo.rows[0].count / 5) + 1;
    const suffix = batchNum === 1 ? '' : ` #${batchNum}`;

    const assocRes = await db.query(
      "SELECT id FROM users WHERE organization_id = $1 AND role = 'associate' AND is_active = true ORDER BY created_at ASC LIMIT 1",
      [orgId]
    );
    const uploaderId = assocRes.rows[0]?.id || req.user.id;

    const tplRes = await db.query(
      "SELECT id FROM templates WHERE (organization_id = $1 OR organization_id IS NULL) AND status = 'active' ORDER BY created_at ASC LIMIT 1",
      [orgId]
    );
    const templateId = tplRes.rows[0]?.id || null;

    const samplesDir = path.resolve(__dirname, '../../../samples');
    const sample1 = path.join(samplesDir, 'contract_risky_1.pdf');
    const sample2 = path.join(samplesDir, 'contract_risky_2.pdf');
    const fallbackPdf = fs.existsSync(sample1) ? sample1 : (fs.existsSync(sample2) ? sample2 : null);

    fs.mkdirSync(config.uploadDir, { recursive: true });

    const copySamplePdf = (preferredPath, outName) => {
      const src = fs.existsSync(preferredPath) ? preferredPath : fallbackPdf;
      if (!src) {
        const minimal = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
        const dest = path.join(config.uploadDir, outName);
        fs.writeFileSync(dest, minimal);
        return { filePath: `uploads/${outName}`, hash: crypto.createHash('sha256').update(minimal).digest('hex') };
      }
      const bytes = fs.readFileSync(src);
      const dest = path.join(config.uploadDir, outName);
      fs.writeFileSync(dest, bytes);
      return { filePath: `uploads/${outName}`, hash: crypto.createHash('sha256').update(bytes).digest('hex') };
    };

    const demoSpecs = [
      {
        title: `Apex Cloud Master Services Agreement${suffix}`,
        filename: `apex_cloud_msa_b${batchNum}.pdf`,
        sample: sample1,
        status: 'in_review',
        score: 88,
        pages: 3,
        daysAgo: 0,
        findings: [
          {
            clause_type: 'liability',
            risk_level: 'HIGH',
            page: 2,
            text_span: 'Vendor total aggregate liability arising under this Agreement shall be wholly unlimited for any breach of performance warranty or data disruption.',
            reason: 'Eliminates mutual liability caps and exposes the enterprise to uncapped consequential damages.',
            suggested_rewrite: 'Neither party aggregate liability arising out of or related to this Agreement shall exceed the total fees paid by Customer in the twelve (12) months preceding the claim.',
            status: 'open',
            comment: 'Need 12-month mutual cap before escalating to Partner.',
          },
          {
            clause_type: 'indemnification',
            risk_level: 'HIGH',
            page: 2,
            text_span: 'Customer shall defend, indemnify, and hold Vendor harmless from all third-party claims regardless of Vendor negligence.',
            reason: 'One-sided indemnification forces Customer to cover Vendor operational negligence.',
            suggested_rewrite: 'Each party shall mutually defend and indemnify the other from third-party claims arising from material breach, gross negligence, or IP infringement.',
            status: 'accepted',
          },
          {
            clause_type: 'payment_terms',
            risk_level: 'LOW',
            page: 1,
            text_span: 'Customer shall pay undisputed invoices within fifteen (15) days of invoice date.',
            reason: 'Shortened Net 15 payment window deviates from corporate Net 30 standard.',
            suggested_rewrite: 'Customer shall pay all undisputed invoices Net 30 days from receipt of formal invoice.',
            status: 'open',
          },
        ],
        tokens: { llm_in: 1840, llm_out: 620, emb_in: 950 },
      },
      {
        title: `GlobalPay Data Processing Addendum (DPA)${suffix}`,
        filename: `globalpay_dpa_b${batchNum}.pdf`,
        sample: sample2,
        status: 'analyzed',
        score: 76,
        pages: 4,
        daysAgo: 1,
        findings: [
          {
            clause_type: 'data_privacy',
            risk_level: 'HIGH',
            page: 3,
            text_span: 'Processor shall notify Controller within thirty (30) days after internal remediation of any confirmed security incident.',
            reason: '30-day breach notice violates GDPR Article 33 and corporate 24-hour notification policy.',
            suggested_rewrite: 'Processor shall notify Controller in writing within twenty-four (24) hours of becoming aware of any confirmed or suspected personal data breach.',
            status: 'open',
            comment: 'DPA breach window must be 24 hours per GDPR Art. 28.',
          },
          {
            clause_type: 'auto_renewal',
            risk_level: 'MEDIUM',
            page: 1,
            text_span: 'Agreement automatically renews for successive three-year terms unless cancelled 180 days prior via certified mail.',
            reason: '180-day certified mail non-renewal window creates multi-year evergreen lock-in.',
            suggested_rewrite: 'Agreement renews for successive one-year terms unless either party provides written notice via email at least sixty (60) days prior to expiration.',
            status: 'open',
          },
        ],
        tokens: { llm_in: 2150, llm_out: 740, emb_in: 1120 },
      },
      {
        title: `Vertex AI Enterprise SaaS Subscription${suffix}`,
        filename: `vertex_saas_b${batchNum}.pdf`,
        sample: sample1,
        status: 'in_review',
        score: 54,
        pages: 3,
        daysAgo: 2,
        findings: [
          {
            clause_type: 'termination_notice',
            risk_level: 'MEDIUM',
            page: 2,
            text_span: 'Provider may terminate Services for convenience upon 10 days notice; Customer has no termination for convenience right.',
            reason: 'Asymmetric termination right leaves Customer without exit protection.',
            suggested_rewrite: 'Either party may terminate this Agreement for convenience upon thirty (30) days prior written notice.',
            status: 'accepted',
          },
          {
            clause_type: 'governing_law',
            risk_level: 'LOW',
            page: 3,
            text_span: 'This Agreement is governed by the laws of Nevada without regard to conflict of law rules.',
            reason: 'Non-standard governing law jurisdiction; corporate playbook prefers Delaware.',
            suggested_rewrite: 'This Agreement shall be governed by the laws of the State of Delaware, with exclusive venue in Wilmington, DE.',
            status: 'dismissed',
          },
        ],
        tokens: { llm_in: 1420, llm_out: 480, emb_in: 780 },
      },
      {
        title: `Nordic Logistics Mutual NDA${suffix}`,
        filename: `nordic_nda_b${batchNum}.pdf`,
        sample: sample2,
        status: 'analyzed',
        score: 28,
        pages: 2,
        daysAgo: 3,
        findings: [
          {
            clause_type: 'confidentiality',
            risk_level: 'LOW',
            page: 2,
            text_span: 'Confidentiality obligations shall survive for ten (10) years following expiration or termination.',
            reason: '10-year survival exceeds standard 3-year commercial confidentiality window.',
            suggested_rewrite: 'Confidentiality obligations shall survive for three (3) years post-termination, except trade secrets which survive as long as protected by law.',
            status: 'open',
          },
        ],
        tokens: { llm_in: 890, llm_out: 290, emb_in: 410 },
      },
      {
        title: `Helios FinTech Platform SLA${suffix}`,
        filename: `helios_sla_b${batchNum}.pdf`,
        sample: sample1,
        status: 'in_review',
        score: 64,
        pages: 3,
        daysAgo: 1,
        findings: [
          {
            clause_type: 'warranty',
            risk_level: 'MEDIUM',
            page: 2,
            text_span: 'Services are provided AS-IS with no uptime SLA commitment or performance warranty.',
            reason: 'Missing 99.9% uptime SLA and 90-day express conformance warranty.',
            suggested_rewrite: 'Provider warrants 99.9% monthly uptime availability and 90-day conformance with documented specifications.',
            status: 'open',
          },
          {
            clause_type: 'intellectual_property',
            risk_level: 'HIGH',
            page: 3,
            text_span: 'All custom integrations and configurations created during onboarding shall remain sole property of Provider.',
            reason: 'Transfers customer-paid deliverable IP to vendor.',
            suggested_rewrite: 'Customer shall own all right, title, and interest in custom deliverables and configurations upon payment.',
            status: 'open',
          },
        ],
        tokens: { llm_in: 1650, llm_out: 510, emb_in: 840 },
      },
    ];

    const demoUsers = [
      { name: `Maya Lin${suffix}`, email: `maya.lin.${batchNum}@demo-seed.local`, role: 'associate' },
      { name: `Daniel Ross${suffix}`, email: `daniel.ross.${batchNum}@demo-seed.local`, role: 'partner' },
      { name: `Priya Nair${suffix}`, email: `priya.nair.${batchNum}@demo-seed.local`, role: 'admin' },
    ];

    const demoPasswordHash = await bcrypt.hash('Demo@123', 10);
    const client = await db.getClient();
    let seededContracts = 0;
    let seededFindings = 0;
    let seededUsers = 0;
    let seededTemplates = 0;

    try {
      await client.query('BEGIN');

      // 1. Seed Users
      for (const u of demoUsers) {
        const insUser = await client.query(
          `INSERT INTO users (organization_id, name, email, password_hash, role, is_active)
           VALUES ($1, $2, $3, $4, $5, true)
           ON CONFLICT (email) DO NOTHING
           RETURNING id`,
          [orgId, u.name, u.email, demoPasswordHash, u.role]
        );
        if (insUser.rowCount > 0) seededUsers++;
      }

      // 2. Seed Playbooks
      const playbookSpecs = [
        {
          name: batchNum === 1 ? 'SaaS & Cloud MSA Playbook' : `SaaS & Cloud MSA Playbook #${batchNum}`,
          desc: 'Cloud vendor baseline enforcing 12-month liability caps, 24h breach notice, and Delaware venue.',
          clauses: [
            ['limitation_of_liability', 'Limitation of Liability', 'Aggregate liability capped at 12 months fees paid.'],
            ['data_privacy', 'Data Privacy & Security', 'GDPR Art. 28 safeguards with 24-hour breach notification.'],
            ['governing_law', 'Governing Law & Jurisdiction', 'Delaware state or federal court exclusive venue.'],
          ],
        },
        {
          name: batchNum === 1 ? 'GDPR & Data Privacy Playbook' : `GDPR & Data Privacy Playbook #${batchNum}`,
          desc: 'Strict EU/UK data processing terms with sub-processor approval and zero telemetry resale.',
          clauses: [
            ['data_privacy', 'Data Privacy & Security', 'Mandatory 24-hour breach notification and SCC safeguards.'],
            ['confidentiality', 'Confidentiality', '3-year post-termination survival; perpetual trade secret protection.'],
          ],
        },
      ];

      for (const pb of playbookSpecs) {
        const exists = await client.query(
          'SELECT id FROM templates WHERE organization_id = $1 AND name = $2 LIMIT 1',
          [orgId, pb.name]
        );
        if (exists.rows.length === 0) {
          const newTpl = await client.query(
            "INSERT INTO templates (organization_id, name, description, status, version, created_by) VALUES ($1, $2, $3, 'active', 1, $4) RETURNING id",
            [orgId, pb.name, pb.desc, req.user.id]
          );
          for (const [ct, title, text] of pb.clauses) {
            await client.query(
              'INSERT INTO template_clauses (template_id, clause_type, title, text) VALUES ($1, $2, $3, $4)',
              [newTpl.rows[0].id, ct, title, text]
            );
          }
          seededTemplates++;
        }
      }

      // 3. Seed Contracts, Findings, Comments, Tokens & Audit Logs
      for (const spec of demoSpecs) {
        const id = crypto.randomUUID();
        const fileMeta = copySamplePdf(spec.sample, `${id}.pdf`);
        await client.query(
          `INSERT INTO contracts (id, organization_id, title, original_filename, file_path, page_count, uploaded_by, template_id, status, overall_risk_score, file_hash, created_at, updated_at, analyzed_at, review_revision, analysis_context)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW() - ($12 || ' days')::interval, NOW() - ($12 || ' days')::interval, NOW() - ($12 || ' days')::interval, 1, $13::jsonb)`,
          [id, orgId, spec.title, spec.filename, fileMeta.filePath, spec.pages, uploaderId, templateId, spec.status, spec.score, fileMeta.hash, String(spec.daysAgo), JSON.stringify({ demo_seed: true, batch: batchNum })]
        );
        seededContracts++;

        for (const f of spec.findings) {
          const fRes = await client.query(
            `INSERT INTO findings (contract_id, clause_type, risk_level, page, text_span, reason, suggested_rewrite, source, verified, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'llm', true, $8)
             RETURNING id`,
            [id, f.clause_type, f.risk_level, f.page, f.text_span, f.reason, f.suggested_rewrite, f.status]
          );
          seededFindings++;
          if (f.comment) {
            await client.query(
              'INSERT INTO comments (finding_id, user_id, body) VALUES ($1, $2, $3)',
              [fRes.rows[0].id, uploaderId, f.comment]
            );
          }
        }

        await client.query(
          `INSERT INTO api_usage (service, tokens_in, tokens_out, contract_id, created_at)
           VALUES ('llm', $1, $2, $4, NOW() - ($5 || ' days')::interval), ('embedding', $3, 0, $4, NOW() - ($5 || ' days')::interval)`,
          [spec.tokens.llm_in, spec.tokens.llm_out, spec.tokens.emb_in, id, String(spec.daysAgo)]
        );

        await client.query(
          `INSERT INTO audit_logs (organization_id, user_id, action, entity, entity_id, metadata, ip, created_at)
           VALUES ($1, $2, 'POST /api/contracts/upload', 'contracts', $3, $4::jsonb, '127.0.0.1', NOW() - ($5 || ' days')::interval)`,
          [orgId, uploaderId, id, JSON.stringify({ demo_seed: true, title: spec.title, batch: batchNum }), String(spec.daysAgo)]
        );
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    return res.status(201).json({
      message: `Added batch #${batchNum}: ${seededContracts} contracts, ${seededFindings} findings, ${seededUsers} users, ${seededTemplates} playbooks`,
      batch: batchNum,
      seeded_contracts: seededContracts,
      seeded_findings: seededFindings,
      seeded_users: seededUsers,
      seeded_templates: seededTemplates,
    });
  } catch (err) {
    next(err);
  }
}

// POST /api/admin/demo-data/clear
async function clearDemoData(req, res, next) {
  try {
    const orgId = req.user.organization_id;
    const scope = req.body?.scope === 'all' ? 'all' : 'demo';
    const client = await db.getClient();
    let deletedCount = 0;
    let deletedUsers = 0;

    try {
      await client.query('BEGIN');

      const targetSql = scope === 'all'
        ? 'SELECT id FROM contracts WHERE organization_id = $1'
        : "SELECT id FROM contracts WHERE organization_id = $1 AND analysis_context->>'demo_seed' = 'true'";
      const targetRes = await client.query(targetSql, [orgId]);
      const ids = targetRes.rows.map((r) => r.id);

      if (ids.length > 0) {
        await client.query('DELETE FROM api_usage WHERE contract_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM review_mail_outbox WHERE snapshot_id IN (SELECT id FROM evidence_snapshots WHERE contract_id = ANY($1::uuid[]))', [ids]);
        await client.query('DELETE FROM final_review_reports WHERE snapshot_id IN (SELECT id FROM evidence_snapshots WHERE contract_id = ANY($1::uuid[]))', [ids]);
        await client.query('DELETE FROM submission_signatures WHERE contract_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM evidence_events WHERE contract_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM evidence_snapshots WHERE contract_id = ANY($1::uuid[])', [ids]);
        await client.query('DELETE FROM approvals WHERE contract_id = ANY($1::uuid[])', [ids]);
        const del = await client.query('DELETE FROM contracts WHERE id = ANY($1::uuid[])', [ids]);
        deletedCount = del.rowCount;
      }

      const delUsers = await client.query(
        "DELETE FROM users WHERE organization_id = $1 AND email LIKE '%@demo-seed.local'",
        [orgId]
      );
      deletedUsers = delUsers.rowCount;

      await client.query(
        "DELETE FROM templates WHERE organization_id = $1 AND (name LIKE 'SaaS & Cloud MSA Playbook%' OR name LIKE 'GDPR & Data Privacy Playbook%')",
        [orgId]
      );

      await client.query(
        "DELETE FROM audit_logs WHERE organization_id = $1 AND metadata->>'demo_seed' = 'true'",
        [orgId]
      );

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    return res.json({
      message: scope === 'all'
        ? `Reset complete: removed ${deletedCount} contract(s) and ${deletedUsers} demo user(s)`
        : `Cleared ${deletedCount} seeded contract(s) and ${deletedUsers} demo user(s)`,
      deleted_contracts: deletedCount,
      deleted_users: deletedUsers,
      scope,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getUsers,
  createUser,
  updateUser,
  setUserStatus,
  resetPassword,
  getAnalytics,
  getAuditLogs,
  getHealth,
  getDemoDataSummary,
  seedDemoData,
  clearDemoData,
};
