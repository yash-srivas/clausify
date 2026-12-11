const { randomInt, randomUUID } = require('node:crypto');
const db = require('../config/db');
const workflow = require('./contractWorkflow');
const { verifyContractAccess } = require('./contractAccess');
const { verifiedContractPdfLength } = require('../utils/verifiedContractPdf');
const { freezeSubmission } = require('./submissionEvidence');
const { canonical, sha256, UUID, MAX_PDF } = require('./evidenceFormat');
const { publicKey, verifySignature, digestOtp, checkOtp } = require('./signingCrypto');
const { MANIFEST, PROOF, CONSENT } = require('./associateProof');
const mail = require('./reviewMail');
const { priorRequestChanges } = require('./reviewFeedback');

const conflict = workflow.workflowConflict;
const invalid = () => conflict('SIGNING_CHALLENGE_INVALID', 'The code or signature is invalid, expired, or already used. Request a fresh code if needed.');

function pepper() {
  const secret = process.env.SIGNING_OTP_PEPPER;
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw Object.assign(new Error('Review signing is unavailable'), { status: 503, code: 'SIGNING_UNAVAILABLE' });
  }
  return secret;
}

function signingKey(value) {
  try { return publicKey(value); } catch {
    throw conflict('INVALID_SIGNING_KEY', 'This browser signing key is invalid');
  }
}

async function currentSigner(client, actor, allowedRoles = ['associate']) {
  const { rows: [user] } = await client.query(`
    SELECT u.id, u.name, u.email, u.role, u.organization_id, o.name AS organization_name
    FROM public.users u JOIN public.organizations o ON o.id=u.organization_id
    WHERE u.id=$1 AND u.role = ANY($2::text[]) AND u.is_active FOR UPDATE OF u`, [actor.id, allowedRoles]);
  if (!user?.organization_id || user.organization_id !== actor.organization_id || !mail.validAddress(user.email)) {
    throw conflict('SIGNER_ACCOUNT_REQUIRED', 'Signing requires an active organization account with a registered email');
  }
  return user;
}

const currentAssociate = (client, actor) => currentSigner(client, actor, ['associate']);

async function credential(client, actor) {
  const { rows: [key] } = await client.query(`
    SELECT public_key, fingerprint, email, enrolled_at FROM public.signing_credentials
    WHERE user_id=$1 AND organization_id=$2 AND revoked_at IS NULL`, [actor.id, actor.organization_id]);
  return key;
}

async function rateLimit(client, userId, purpose) {
  const { rows: [row] } = await client.query(`
    SELECT count(*)::int AS requests, coalesce(max(created_at) FILTER (WHERE purpose=$2) >
      clock_timestamp() - interval '30 seconds',false) AS recent
    FROM public.signing_challenges WHERE user_id=$1 AND created_at > clock_timestamp() - interval '15 minutes'`, [userId, purpose]);
  if (row.requests >= 5 || row.recent) {
    throw Object.assign(new Error('Wait before requesting another verification code'), { status: 429, code: 'SIGNING_RATE_LIMIT' });
  }
}

async function issue(client, user, purpose, contractId, publicKeyText, fields, secret) {
  const id = randomUUID();
  const otp = String(randomInt(100000000)).padStart(8, '0');
  const { rows: [{ time }] } = await client.query('SELECT clock_timestamp() AS time');
  const expiresAt = new Date(time.getTime() + 600000);
  const manifest = canonical({ ...fields, challenge_id: id, issued_at: time.toISOString(), expires_at: expiresAt.toISOString() });
  await client.query(`
    INSERT INTO public.signing_challenges (id,user_id,email,purpose,contract_id,manifest,public_key,otp_digest,expires_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [id, user.id, user.email, purpose, contractId, manifest, publicKeyText, digestOtp(secret, id, otp), expiresAt]);
  return { manifest, challenge_id: id, expires_at: expiresAt.toISOString(), otp, email: user.email, purpose };
}

function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return null;
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(6, Math.max(2, local.length - 3)))}${local.slice(-1)}@${domain}`;
}

async function deliver({ otp, email, purpose, ...result }) {
  try {
    await mail.sendOtp(email, otp, purpose);
  } catch {
    throw Object.assign(new Error('The verification code could not be sent. Try again later.'), { status: 503, code: 'SIGNING_EMAIL_UNAVAILABLE' });
  }
  return { ...result, masked_email: maskEmail(email) };
}

async function beginEnrollment(actor, publicKeyText) {
  const secret = pepper();
  const { der } = signingKey(publicKeyText);
  const pending = await workflow.withTransaction(async (client) => {
    const user = await currentSigner(client, actor, ['associate', 'partner']);
    if (await credential(client, user)) throw conflict('SIGNING_KEY_EXISTS', 'This account already has an active signing key');
    await rateLimit(client, user.id, 'enroll');
    return issue(client, user, 'enroll', null, publicKeyText, {
      format: 'clausify.associate.enrollment.v1', associate_id: user.id, organization_id: user.organization_id,
      credential_sha256: sha256(der),
    }, secret);
  });
  return deliver(pending);
}

async function reserveChallenge(actor, body, purpose, contractId = null) {
  if (typeof body?.challenge_id !== 'string' || !UUID.test(body.challenge_id)) throw invalid();
  const secret = pepper();
  // Debit the attempt in its own statement so a failed OTP or business transaction cannot refund it.
  const { rows: [challenge] } = await db.query(`
    UPDATE public.signing_challenges SET attempts=attempts+1
    WHERE id=$1 AND user_id=$2 AND purpose=$3 AND contract_id IS NOT DISTINCT FROM $4::uuid
      AND expires_at > clock_timestamp() AND consumed_at IS NULL AND attempts < 5
    RETURNING id, email, manifest, public_key, otp_digest`, [body.challenge_id, actor.id, purpose, contractId]);
  if (!challenge || !checkOtp(secret, challenge.id, body.otp, challenge.otp_digest) ||
      !verifySignature(signingKey(challenge.public_key).key, Buffer.from(challenge.manifest), body.signature)) throw invalid();
  return challenge;
}

async function consume(client, challenge, user) {
  if (challenge.email !== user.email) throw invalid();
  const { rows: [row] } = await client.query(`
    WITH locked AS MATERIALIZED (
      SELECT id FROM public.signing_challenges WHERE id=$1 AND user_id=$2 AND email=$3 AND consumed_at IS NULL FOR UPDATE
    ), accepted_at AS MATERIALIZED (
      SELECT id, clock_timestamp() AS instant FROM locked
    )
    UPDATE public.signing_challenges c SET consumed_at=a.instant FROM accepted_at a
    WHERE c.id=a.id AND c.expires_at > a.instant RETURNING c.consumed_at`,
  [challenge.id, user.id, user.email]);
  if (!row) throw invalid();
  return row.consumed_at.toISOString();
}

async function finishEnrollment(actor, body) {
  const challenge = await reserveChallenge(actor, body, 'enroll');
  const manifest = JSON.parse(challenge.manifest);
  return workflow.withTransaction(async (client) => {
    const user = await currentSigner(client, actor, ['associate', 'partner']);
    if (manifest.associate_id !== user.id || manifest.organization_id !== user.organization_id) throw invalid();
    await consume(client, challenge, user);
    const { rows: [key] } = await client.query(`
      INSERT INTO public.signing_credentials (user_id,organization_id,email,public_key,fingerprint)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING fingerprint`,
    [user.id, user.organization_id, user.email, challenge.public_key, manifest.credential_sha256]);
    if (!key) throw conflict('SIGNING_KEY_EXISTS', 'This signing key or account already has an enrollment');
    return key;
  });
}

async function intendedPartner(client, organizationId, partnerId) {
  if (typeof partnerId !== 'string' || !UUID.test(partnerId)) throw conflict('PARTNER_REQUIRED', 'Choose a Partner');
  const { rows: [partner] } = await client.query(`
    SELECT id, name FROM public.users WHERE id=$1 AND organization_id=$2 AND role='partner' AND is_active FOR SHARE`,
  [partnerId, organizationId]);
  if (!partner) throw conflict('PARTNER_REQUIRED', 'Choose an active Partner in your organization');
  return partner;
}

async function pdfLength(contract) {
  const length = await verifiedContractPdfLength(contract.file_path, contract.file_hash);
  if (Number(length) > MAX_PDF) throw conflict('SIGNED_PDF_TOO_LARGE', 'The PDF exceeds the evidence verification limit');
  return length;
}

async function assertEvidenceBudget(client, contractId, snapshotId, actorId) {
  try {
    await client.query('SELECT 1 FROM public.read_submission_evidence($1,$2,$3)', [contractId, snapshotId, actorId]);
  } catch (error) {
    if (error.code === 'P1D04') throw conflict('REVIEW_EVIDENCE_TOO_LARGE', 'This review exceeds the evidence verification limit');
    throw error;
  }
}

async function beginSubmission(actor, contractId, body) {
  const secret = pepper();
  const pending = await workflow.withLockedContract(contractId, async (client, contract) => {
    verifyContractAccess(contract, actor);
    workflow.assertReviewEditable(contract.status);
    workflow.assertReviewRevision(body?.review_revision, contract.review_revision);
    const user = await currentAssociate(client, actor);
    const key = await credential(client, user);
    if (!key || key.email !== user.email) throw conflict('SIGNING_KEY_REQUIRED', 'Enroll a signing key for the current registered email');
    await rateLimit(client, user.id, 'submit');
    const partner = await intendedPartner(client, user.organization_id, body.partner_id);
    const length = await pdfLength(contract);
    const changes = await priorRequestChanges(client, contract.id);

    // Reuse the actual snapshot writer. The temporary transition and snapshot are rolled back before issuing the challenge.
    await client.query('SAVEPOINT signing_preview');
    const escalated = await workflow.transitionLockedContract(client, contract, workflow.STATUSES.ESCALATED);
    const frozen = await freezeSubmission(client, contract, user.id, escalated.review_revision, length);
    await assertEvidenceBudget(client, contract.id, frozen.snapshot_id, user.id);
    await client.query('ROLLBACK TO SAVEPOINT signing_preview');
    await client.query('RELEASE SAVEPOINT signing_preview');
    return issue(client, user, 'submit', contract.id, key.public_key, {
      format: MANIFEST, algorithm: 'ES256', consent: CONSENT, contract_id: contract.id, organization_id: user.organization_id,
      organization_name: user.organization_name,
      associate_id: user.id, associate_role: 'associate', partner_id: partner.id,
      draft_revision: contract.review_revision, pending_revision: escalated.review_revision,
      snapshot_sha256: frozen.snapshot_sha256, pdf_sha256: contract.file_hash.toLowerCase(), credential_sha256: key.fingerprint,
      ...(changes ? { responds_to: changes } : {}),
    }, secret);
  });
  return deliver(pending);
}

async function finalizeSignature(client, contract, actor, challenge, signature, after, frozen) {
  const user = await currentAssociate(client, actor);
  const m = JSON.parse(challenge.manifest);
  const key = await credential(client, user);
  if (m.contract_id !== contract.id || m.organization_id !== user.organization_id || m.organization_name !== user.organization_name ||
      m.associate_id !== user.id || m.draft_revision !== contract.review_revision ||
      m.pending_revision !== after.review_revision || m.pdf_sha256 !== contract.file_hash.toLowerCase() ||
      m.snapshot_sha256 !== frozen.snapshot_sha256) {
    throw conflict('SIGNED_REVIEW_CHANGED', 'The review changed after the signing code was issued. Start signing again.');
  }
  if (!key || key.email !== user.email || key.public_key !== challenge.public_key || key.fingerprint !== m.credential_sha256) throw invalid();
  const changes = await priorRequestChanges(client, contract.id);
  if (canonical(m.responds_to ?? null) !== canonical(changes)) {
    throw conflict('SIGNED_REVIEW_CHANGED', 'The preceding Partner decision changed. Start signing again.');
  }
  const partner = await intendedPartner(client, user.organization_id, m.partner_id);
  const authorizedAt = await consume(client, challenge, user);
  const proof = Buffer.from(canonical({ format: PROOF, manifest: m, public_key: key.public_key,
    enrolled_at: key.enrolled_at.toISOString(), authorized_at: authorizedAt, signature }));
  const digest = sha256(proof);
  await client.query(`
    INSERT INTO public.submission_signatures
      (snapshot_id,contract_id,organization_id,signer_id,partner_id,credential_fingerprint,challenge_id,proof_bytes,proof_sha256)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
  [frozen.snapshot_id, contract.id, user.organization_id, user.id, partner.id, key.fingerprint, challenge.id, proof, digest]);
  return { digest, partnerId: partner.id, respondsTo: changes };
}

async function beginPartnerDecision(actor, contractId, body) {
  const secret = pepper();
  const pending = await workflow.withLockedContract(contractId, async (client, contract) => {
    verifyContractAccess(contract, actor);
    if (actor.role !== 'partner' || contract.status !== workflow.STATUSES.ESCALATED) {
      throw conflict('STALE_REVIEW_DECISION', 'This review is no longer pending escalation.');
    }
    workflow.assertReviewRevision(body?.review_revision, contract.review_revision);
    if (contract.assigned_partner_id && contract.assigned_partner_id !== actor.id) {
      throw Object.assign(new Error('This review was assigned to a different Partner'), { status: 403, code: 'PARTNER_NOT_ASSIGNED' });
    }
    const user = await currentSigner(client, actor, ['partner']);
    const key = await credential(client, user);
    if (!key || key.email !== user.email) throw conflict('SIGNING_KEY_REQUIRED', 'Enroll a signing key for the current registered email');
    await rateLimit(client, user.id, 'decision');
    const decision = body?.decision;
    if (!['approved', 'rejected', 'changes_requested'].includes(decision)) {
      throw Object.assign(new Error('Invalid decision type'), { status: 400, code: 'INVALID_DECISION' });
    }
    const { rows: [snap] } = await client.query(
      `SELECT id, encode(snapshot_hash, 'hex') AS snapshot_sha256 FROM public.evidence_snapshots
       WHERE contract_id = $1 AND pending_review_revision = $2 LIMIT 1`,
      [contract.id, contract.review_revision]
    );
    if (!snap || body?.snapshot_id !== snap.id) {
      throw conflict('SUBMISSION_SNAPSHOT_REQUIRED', 'The decision must identify the exact pending snapshot.');
    }
    const noteText = typeof body?.note === 'string' ? body.note : null;
    const noteSha = noteText === null ? null : sha256(Buffer.from(noteText, 'utf8'));
    return issue(client, user, 'decision', contract.id, key.public_key, {
      format: 'clausify.partner.decision.v1', algorithm: 'ES256',
      contract_id: contract.id, organization_id: user.organization_id, organization_name: user.organization_name,
      partner_id: user.id, partner_role: 'partner', snapshot_id: snap.id, snapshot_sha256: snap.snapshot_sha256,
      pdf_sha256: contract.file_hash.toLowerCase(), review_revision: contract.review_revision,
      decision, note_sha256: noteSha, credential_sha256: key.fingerprint,
    }, secret);
  });
  return deliver(pending);
}

async function verifyPartnerDecision(client, contract, actor, challenge, signature, { decision, note, snapshotId }) {
  const user = await currentSigner(client, actor, ['partner']);
  const m = JSON.parse(challenge.manifest);
  const key = await credential(client, user);
  const noteSha = note == null ? null : sha256(Buffer.from(String(note), 'utf8'));
  if (m.format !== 'clausify.partner.decision.v1' || m.contract_id !== contract.id ||
      m.organization_id !== user.organization_id || m.partner_id !== user.id ||
      m.review_revision !== contract.review_revision || m.snapshot_id !== snapshotId ||
      m.decision !== decision || m.note_sha256 !== noteSha) {
    throw conflict('SIGNED_REVIEW_CHANGED', 'The decision details changed after the signing code was issued. Start signing again.');
  }
  if (!key || key.email !== user.email || key.public_key !== challenge.public_key || key.fingerprint !== m.credential_sha256) {
    throw invalid();
  }
  const authorizedAt = await consume(client, challenge, user);
  const proof = Buffer.from(canonical({
    format: 'clausify.partner.decision.proof.v1', manifest: m, public_key: key.public_key,
    enrolled_at: key.enrolled_at.toISOString(), authorized_at: authorizedAt, signature,
  }));
  return {
    partner_signing_proof_sha256: sha256(proof),
    partner_credential_fingerprint: key.fingerprint,
    partner_signed_at: authorizedAt,
  };
}

module.exports = { beginEnrollment, finishEnrollment, credential, beginSubmission, reserveChallenge,
  finalizeSignature, beginPartnerDecision, verifyPartnerDecision, pdfLength, assertEvidenceBudget };
