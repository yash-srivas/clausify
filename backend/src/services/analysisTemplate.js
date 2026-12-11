const db = require('../config/db');

async function resolveAnalysisTemplate(organizationId, requestedId, connection = db, { allowArchived = false } = {}) {
  if (requestedId && (typeof requestedId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(requestedId))) {
    throw Object.assign(new Error('Invalid benchmark template ID'), { status: 400, code: 'INVALID_ANALYSIS_TEMPLATE' });
  }
  const result = await connection.query(
    `SELECT id, organization_id FROM templates WHERE (status = 'active' OR ($3::boolean AND status = 'archived'))
       AND (organization_id = $1 OR organization_id IS NULL)
       AND ($2::uuid IS NULL OR id = $2)
     ORDER BY (organization_id IS NULL), updated_at DESC, id LIMIT 2`,
    [organizationId, requestedId || null, Boolean(allowArchived && requestedId)]
  );
  if (!result.rows.length) {
    const status = requestedId ? 404 : 409;
    const message = requestedId ? 'Active benchmark template not found' : 'No active benchmark template is available';
    throw Object.assign(new Error(message), { status, code: requestedId ? 'ANALYSIS_TEMPLATE_NOT_FOUND' : 'ANALYSIS_TEMPLATE_REQUIRED' });
  }
  if (result.rows.length > 1 && result.rows[0].organization_id === result.rows[1].organization_id) {
    throw Object.assign(new Error('Multiple active benchmarks are available. Choose a template explicitly.'), {
      status: 409, code: 'ANALYSIS_TEMPLATE_AMBIGUOUS',
    });
  }
  return result.rows[0].id;
}

module.exports = { resolveAnalysisTemplate };
