import crypto from 'node:crypto';

function reference() {
  return `MOCK-${crypto.randomUUID()}`;
}

export async function requestUssdPush({ phone, amount, reference: paymentReference }) {
  const provider = (process.env.PAYMENT_PROVIDER || 'MOCK').toUpperCase();
  if (provider === 'MOCK') {
    return { provider: 'MOCK', providerReference: reference(), status: 'successful', message: 'Development payment accepted.' };
  }

  if (provider !== 'HTTP') throw new Error(`Unsupported PAYMENT_PROVIDER: ${provider}`);
  if (!process.env.PAYMENT_API_URL || !process.env.PAYMENT_API_TOKEN) throw new Error('Payment provider is not configured.');

  const response = await fetch(process.env.PAYMENT_API_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.PAYMENT_API_TOKEN}` },
    body: JSON.stringify({ phone, amount, reference: paymentReference, callbackUrl: process.env.PAYMENT_CALLBACK_URL || undefined }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `Payment provider returned ${response.status}`);
  return {
    provider,
    providerReference: data.reference || data.transactionId || data.id || paymentReference,
    status: data.status === 'successful' || data.status === 'success' ? 'successful' : 'pending',
    message: data.message || 'USSD push sent. Confirm it on your phone.',
  };
}
