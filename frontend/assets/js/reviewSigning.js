import { api } from './api.js';
import { getUser } from './auth.js';

const base64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

async function browserKey(account, value) {
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('clausify-signing', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('keys');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('This browser could not open its private signing-key storage.'));
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction('keys', value ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('keys');
      const request = value === 'delete' ? store.delete(account) : value ? store.add(value, account) : store.get(account);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(new Error('This browser could not access its signing key. Reload the page and try again.'));
    });
  } finally {
    db.close();
  }
}

function signingDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'cl-dialog';
  dialog.setAttribute('aria-labelledby', 'review-signing-title');
  dialog.innerHTML = `
    <form method="dialog" style="padding:24px; display:flex; flex-direction:column; gap:16px;">
      <h2 id="review-signing-title" class="h2"></h2>
      <p class="text-sm text-muted" data-description></p>
      <div class="field" data-field></div>
      <div style="display:flex; justify-content:flex-end; gap:8px;">
        <button type="button" class="btn btn-secondary" data-cancel>Cancel</button>
        <button type="submit" value="continue" class="btn btn-primary" data-continue></button>
      </div>
    </form>`;
  document.body.append(dialog);
  const title = dialog.querySelector('h2');
  const description = dialog.querySelector('[data-description]');
  const field = dialog.querySelector('[data-field]');
  const button = dialog.querySelector('[data-continue]');
  dialog.querySelector('[data-cancel]').addEventListener('click', () => dialog.close('cancel'));
  function ask({ heading, details, label, control, action }) {
    return new Promise(resolve => {
      title.textContent = heading;
      description.textContent = details;
      const text = document.createElement('label');
      text.className = 'field-label';
      text.textContent = label;
      text.htmlFor = 'review-signing-field';
      control.id = 'review-signing-field';
      field.replaceChildren(text, control);
      button.textContent = action;
      dialog.returnValue = '';
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'continue' ? control.value : null), { once: true });
      dialog.showModal();
      control.focus();
    });
  }
  return { ask, remove: () => dialog.remove() };
}

async function proof(dialog, challenge, key, options) {
  const input = document.createElement('input');
  input.type = 'password';
  input.inputMode = 'numeric';
  input.autocomplete = 'one-time-code';
  input.className = 'input';
  input.pattern = '[0-9]{8}';
  input.maxLength = 8;
  input.required = true;
  const otp = await dialog.ask({ ...options, label: '8-digit email code', control: input });
  input.value = '';
  if (!otp) return null;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey,
    new TextEncoder().encode(challenge.manifest));
  return { otp, signature: base64url(signature), challenge_id: challenge.challenge_id };
}

async function authorize(dialog, challenge, key, options, complete) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const authorization = await proof(dialog, challenge, key, {
      ...options, details: attempt ? `The code was not accepted. ${options.details}` : options.details,
    });
    if (!authorization) return null;
    try {
      return await complete(authorization);
    } catch (error) {
      if (error.code !== 'SIGNING_CHALLENGE_INVALID' || attempt === 4 || Date.now() >= Date.parse(challenge.expires_at)) throw error;
    }
  }
}

async function ensureSigningKey(dialog, account) {
  const { credential, retired_keys: retiredKeys } = await api.get('/signing/credential');
  let key = await browserKey(account);
  if (!credential && key && retiredKeys.includes(key.publicKey)) {
    await browserKey(account, 'delete');
    key = null;
  }
  if (!key && !credential) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    key = { privateKey: pair.privateKey, publicKey: base64url(await crypto.subtle.exportKey('spki', pair.publicKey)) };
    await browserKey(account, key);
  }
  if (credential && key?.publicKey !== credential.public_key) {
    throw new Error('Use the browser that enrolled your signing key, or contact your organization for recovery.');
  }
  if (!credential) {
    const challenge = await api.post('/signing/enroll/challenge', { public_key: key.publicKey });
    const target = challenge.masked_email ? ` (${challenge.masked_email})` : '';
    const enrollment = await authorize(dialog, challenge, key, { heading: 'Verify this browser signing key',
      details: `Enter the 8-digit code sent to your registered email${target} to bind this key to your organization account.`,
      action: 'Verify signing key' }, authorization => api.post('/signing/enroll', authorization));
    if (!enrollment) return null;
  }
  return key;
}

export async function signReview(contract) {
  if (!window.isSecureContext || !window.crypto?.subtle) throw new Error('Signing requires HTTPS or a loopback browser origin.');
  const user = getUser();
  if (user?.role !== 'associate' || !user.organization_id) throw new Error('An Associate organization account is required.');
  const account = `${user.organization_id}:${user.id}`;
  const dialog = signingDialog();
  try {
    const { partners } = await api.get(`/contracts/${contract.id}/signing/partners`);
    if (!partners.length) throw new Error('Your organization has no active Partner to receive this review.');
    const picker = document.createElement('select');
    picker.className = 'select';
    picker.append(...partners.map(partner => new Option(partner.name, partner.id)));
    const partnerId = await dialog.ask({ heading: 'Sign and submit review', details: 'Choose the Partner authorized to decide this signed revision.',
      label: 'Partner', control: picker, action: 'Continue' });
    if (!partnerId) return null;

    const key = await ensureSigningKey(dialog, account);
    if (!key) return null;

    const challenge = await api.post(`/contracts/${contract.id}/signing/challenge`, {
      partner_id: partnerId, review_revision: contract.review_revision,
    });
    const manifest = JSON.parse(challenge.manifest);
    if (manifest.format !== 'clausify.associate.signing.v1' || manifest.partner_id !== partnerId ||
        manifest.contract_id !== contract.id || manifest.associate_id !== user.id ||
        manifest.organization_id !== user.organization_id || manifest.draft_revision !== contract.review_revision) {
      throw new Error('The signing request does not match this review.');
    }
    return await authorize(dialog, challenge, key, { heading: 'Authorize your signature',
      details: `Enter the 8-digit code sent to ${challenge.masked_email || 'your registered email'} to sign revision ${manifest.pending_revision} for ${partners.find(p => p.id === partnerId).name}. Your signature covers the original PDF and the frozen findings, rewrites, dispositions, and comments.`,
      action: 'Sign and submit' }, authorization => api.post(`/contracts/${contract.id}/submit`, {
      ...authorization, review_revision: contract.review_revision,
    }));
  } finally {
    dialog.remove();
  }
}

export async function signPartnerDecision({ contractId, reviewRevision, snapshotId, action, decision, note, acknowledgeMaterialRisks }) {
  if (!window.isSecureContext || !window.crypto?.subtle) throw new Error('Signing requires HTTPS or a loopback browser origin.');
  const user = getUser();
  if (user?.role !== 'partner' || !user.organization_id) throw new Error('A Partner organization account is required.');
  const account = `${user.organization_id}:${user.id}`;
  const dialog = signingDialog();
  try {
    const key = await ensureSigningKey(dialog, account);
    if (!key) return null;
    const challenge = await api.post(`/contracts/${contractId}/decision/challenge`, {
      review_revision: reviewRevision, snapshot_id: snapshotId, decision, note: note || null,
    });
    const manifest = JSON.parse(challenge.manifest);
    if (manifest.format !== 'clausify.partner.decision.v1' || manifest.contract_id !== contractId ||
        manifest.partner_id !== user.id || manifest.snapshot_id !== snapshotId || manifest.decision !== decision) {
      throw new Error('The decision signing request does not match this review.');
    }
    const label = decision === 'approved' ? 'Approve' : decision === 'rejected' ? 'Reject' : 'Request Changes';
    return await authorize(dialog, challenge, key, {
      heading: `Sign Partner Decision (${label})`,
      details: `Enter the 8-digit code sent to ${challenge.masked_email || 'your registered email'} to sign your ${label.toLowerCase()} decision on revision ${reviewRevision}. Your browser signing key binds your identity and rationale to this frozen review.`,
      action: `Sign & ${label}`,
    }, authorization => api.post(`/contracts/${contractId}/${action}`, {
      ...authorization, note, review_revision: reviewRevision, snapshot_id: snapshotId,
      ...(acknowledgeMaterialRisks ? { acknowledge_material_risks: true } : {}),
    }));
  } finally {
    dialog.remove();
  }
}
