// The "paste your 360dialog API key" connect flow, kept free of React and the
// network so the component only wires these decisions to IO.

export const D360_PROVIDER = '360dialog';

export function accountProvider(cred) {
  const provider = cred && cred.details && cred.details.provider;
  return provider || 'meta';
}

export function isD360Account(cred) {
  return !!cred && cred.entity === 'whatsapp_business' && accountProvider(cred) === D360_PROVIDER;
}

// null when the key can be sent, otherwise what to tell the researcher.
export function validateApiKey(raw) {
  const key = typeof raw === 'string' ? raw.trim() : '';
  if (!key) return 'Paste the API key 360dialog gave you for this number.';
  if (/\s/.test(key)) return 'An API key has no spaces in it. Copy it again from the 360dialog Hub.';
  return null;
}

// What to tell the researcher after POST /whatsapp/360dialog/connect answered.
export function describeConnectResult(status, body) {
  const b = body || {};
  const account = b.account || b;
  const number = account.display_phone_number || account.phone_number_id;
  if (status === 200 || status === 201) {
    return {
      ok: true,
      message: `${number ? `WhatsApp ${number}` : 'The number'} is connected through 360dialog.`,
    };
  }
  const reason = typeof b.error === 'string' ? b.error : (b.error && b.error.message) || null;
  if (status === 502 && b.account) {
    return { ok: false, message: reason || 'The number is connected, but its webhook could not be set. Submit the key again.' };
  }
  return { ok: false, message: reason || `Connecting failed (HTTP ${status}).` };
}
