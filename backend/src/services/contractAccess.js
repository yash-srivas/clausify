function verifyContractAccess(contract, user, entity = 'Contract') {
  const owner = contract && user && (contract.uploaded_by || contract.uploader_id) === user.id;
  const inScope = contract && user && (contract.organization_id === null
    ? owner
    : Boolean(user.organization_id) && contract.organization_id === user.organization_id);
  if (!inScope) {
    throw Object.assign(new Error(`${entity} not found`), { status: 404, code: `${entity.toUpperCase()}_NOT_FOUND` });
  }
  if (user.role === 'associate' && !owner) {
    throw Object.assign(new Error(`You do not have permission to access this ${entity.toLowerCase()}`), { status: 403, code: 'FORBIDDEN' });
  }
  const assignedPartnerId = contract.assigned_partner_id || contract.partner_id || null;
  if (assignedPartnerId && user.role === 'partner' && assignedPartnerId !== user.id) {
    throw Object.assign(new Error(`Only the assigned Partner can access this ${entity.toLowerCase()}`), { status: 403, code: 'FORBIDDEN' });
  }
}

module.exports = { verifyContractAccess };
