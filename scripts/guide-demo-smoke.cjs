const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto, createHash, createPublicKey } = require('node:crypto');
const { verifyBundle } = require('../backend/src/services/evidenceBundle');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const b64 = value => Buffer.from(value).toString('base64url');
const sha256 = value => createHash('sha256').update(value).digest('hex');

module.exports = async ({ site, inbox, accounts, template, makePdf, sampleDirectory, store, publicKey, witness }) => {
  async function api(method, endpoint, token, body, expected = 200, binary = false) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const response = await fetch(`${site}/api${endpoint}`, { method, headers, body, signal: AbortSignal.timeout(20000) });
    if (response.status !== expected) {
      const details = await response.json().catch(() => null);
      throw new Error(`Demo ${method} ${endpoint} returned ${response.status} (${details?.error?.code || details?.state || 'unknown'})`);
    }
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
  }

  async function login(account) {
    const reply = await api('POST', '/auth/login', null, { email: account.email, password: account.password });
    return { ...account, token: reply.token };
  }

  async function messages(email) {
    return fetch(`${inbox}/messages?to=${encodeURIComponent(email)}`).then(response => response.json());
  }

  async function challengeProof(account, challenge, purpose) {
    const mail = (await messages(account.email)).find(message => message.purpose === purpose);
    assert.match(mail?.otp, /^\d{8}$/);
    return { challenge_id: challenge.challenge_id, otp: mail.otp,
      signature: b64(await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, account.key.privateKey, Buffer.from(challenge.manifest))) };
  }

  async function enroll(account) {
    account.key = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    const public_key = b64(await webcrypto.subtle.exportKey('spki', account.key.publicKey));
    const challenge = await api('POST', '/signing/enroll/challenge', account.token, { public_key });
    await api('POST', '/signing/enroll', account.token, await challengeProof(account, challenge, 'enroll'));
  }

  async function upload(account, title, bytes) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'application/pdf' }), 'vendor-services.pdf');
    form.append('title', title);
    form.append('template_id', template);
    const { contract } = await api('POST', '/contracts', account.token, form, 202);
    for (let attempts = 0; attempts < 140; attempts++) {
      const state = (await api('GET', `/contracts/${contract.id}`, account.token)).contract.status;
      if (state === 'failed') throw new Error(`Demo analysis failed for ${title}`);
      if (state === 'analyzed') return contract.id;
      await wait(350);
    }
    throw new Error(`Demo analysis did not complete for ${title}`);
  }

  const review = (account, id) => api('GET', `/contracts/${id}/findings`, account.token);
  function url(id, snapshotId, action) { return `/contracts/${id}/evidence/${snapshotId}/${action}`; }
  async function sign(account, partner, id, original) {
    const { contract } = await review(account, id);
    const challenge = await api('POST', `/contracts/${id}/signing/challenge`, account.token, {
      review_revision: contract.review_revision, partner_id: partner.id,
    });
    const manifest = JSON.parse(challenge.manifest);
    assert.equal(manifest.pdf_sha256, sha256(original));
    assert.equal(manifest.partner_id, partner.id);
    const proof = await challengeProof(account, challenge, 'submit');
    const { contract: submitted } = await api('POST', `/contracts/${id}/submit`, account.token,
      { ...proof, review_revision: contract.review_revision });
    return { id, revision: submitted.review_revision, snapshot: submitted.submission_snapshot.id };
  }

  async function verify(partner, target) {
    for (let attempts = 0; attempts < 60; attempts++) {
      const response = await api('GET', url(target.id, target.snapshot, 'verify'), partner.token);
      if (response.state === 'VERIFIED_THROUGH_CHECKPOINT') {
        assert.equal(response.signing.status, 'VERIFIED_LOCAL_SIGNATURE');
        assert.equal(response.signing.partner_id, partner.id);
        return response;
      }
      assert.equal(response.state, 'PENDING_CHECKPOINT');
      await wait(250);
    }
    throw new Error('Demo checkpoint was not published');
  }

  async function decision(partner, target, action, note) {
    const state = await verify(partner, target);
    return api('POST', `/contracts/${target.id}/${action}`, partner.token, {
      review_revision: target.revision, snapshot_id: target.snapshot, note,
      ...(action === 'approve' && state.material_findings?.length ? { acknowledge_material_risks: true } : {}),
    });
  }

  const [associate, partner, qa, rejector] = await Promise.all(accounts.map(login));
  const [sample, original, rejectedOriginal] = await Promise.all([
    makePdf(null, 'Ready to review guide example'),
    makePdf(null, 'Approval example with a prior Request Changes decision'),
    makePdf(null, 'Rejection example'),
  ]);
  const ready = await upload(associate, 'Guide walkthrough — ready to review', sample);
  assert.ok((await review(associate, ready)).findings.length);
  await enroll(qa);
  const approved = await upload(qa, 'Demo example — approved after revisions', original);
  const draft = await review(qa, approved);
  const eligible = draft.findings.find(candidate => candidate.clause_type === 'liability' && candidate.risk_level);
  assert.ok(eligible, 'Demo PDF should produce a sourced liability issue');
  const finding = `/findings/${eligible.id}`;
  const accepted = await api('PATCH', finding, qa.token, { status: 'accepted', review_revision: draft.contract.review_revision });
  const rewritten = await api('PATCH', finding + '/rewrite', qa.token, { replacement_text: 'Aggregate liability is limited to twelve months of fees, subject to separately agreed exceptions.', review_revision: accepted.review_revision });
  await api('POST', finding + '/comments', qa.token, { body: 'Request a negotiated liability cap before final review.', review_revision: rewritten.review_revision }, 201);

  const first = await sign(qa, partner, approved, original);
  const nextSigningAt = Date.now() + 30500;
  const reopened = await decision(partner, first, 'request-changes', 'Please record whether the limitation is a condition of approval.');
  await api('POST', finding + '/comments', qa.token, { body: 'Condition recorded. Use twelve months of fees as the aggregate cap.', review_revision: reopened.contract.review_revision }, 201);

  await enroll(rejector);
  const rejected = await upload(rejector, 'Demo example — rejected', rejectedOriginal);
  const rejectTarget = await sign(rejector, partner, rejected, rejectedOriginal);
  await decision(partner, rejectTarget, 'reject', 'Unlimited liability is outside the demo organization’s risk appetite.');
  assert.match((await verify(partner, rejectTarget)).final_report_sha256, /^[a-f0-9]{64}$/);
  await wait(Math.max(0, nextSigningAt - Date.now()));

  const final = await sign(qa, partner, approved, original);
  assert.notEqual(final.snapshot, first.snapshot);
  await decision(partner, final, 'approve', 'Approved for the demonstration after the condition was documented.');
  const verified = await verify(partner, final);
  assert.equal(verified.final_report.version, '2.1');
  const report = await api('GET', url(final.id, final.snapshot, 'report'), partner.token, undefined, 200, true);
  assert.ok(report.subarray(0, 5).equals(Buffer.from('%PDF-')));
  assert.equal(sha256(report), verified.final_report_sha256);
  assert.ok(report.equals(await api('GET', url(final.id, final.snapshot, 'report'), partner.token, undefined, 200, true)));
  fs.writeFileSync(path.join(sampleDirectory, 'Completed-Final-Review.pdf'), report);
  const archive = await api('GET', url(final.id, final.snapshot, 'export'), partner.token, undefined, 200, true);
  const archivePath = path.join(sampleDirectory, 'Completed-Signed-Evidence.tar');
  fs.writeFileSync(archivePath, archive);
  const receipt = (await store.readLatest(final.id)).envelope;
  const result = await verifyBundle(archivePath, receipt, createPublicKey(fs.readFileSync(publicKey)), witness.CHECKPOINT_STORE_ID);
  assert.equal(result.associate_signature, 'VERIFIED_LOCAL_SIGNATURE');
  assert.equal(result.final_report_sha256, sha256(report));
  for (let attempt = 0; attempt < 40; attempt++) {
    const a = await messages(qa.email);
    const b = await messages(partner.email);
    const c = await messages(rejector.email);
    if (a.some(m => m.text.includes('requested changes')) && a.some(m => m.text.includes('approved')) &&
        b.some(m => m.text.includes('waiting for your verification')) && c.some(m => m.text.includes('rejected'))) {
      console.log('Verified signed upload, AI review, OTP, all three decisions, mail capture, final report and detached offline evidence');
      return { readyReview: `${site}/associate/review.html?id=${ready}`, approved: final.id, rejected: rejectTarget.id };
    }
    await wait(250);
  }
  throw new Error('Demo notifications did not reach the local inbox');
};
