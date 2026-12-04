// The Express app: routes, validation and static files. index.js starts it, and `npm run check`
// imports it, so broken wiring fails there.
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  checkOrderLookup,
  completeFirstPayment,
  customerIdForOrder,
  isOrderId,
  SIGNUP_FLOW,
} from './first-payment.js';
import { HttpError } from './http-error.js';
import * as primer from './primer.js';
import * as billing from './stripe.js';
import { primerWebhook, stripeWebhook } from './webhooks.js';

export const app = express();

// Webhooks need the raw body to verify their signatures, so they are mounted
// before express.json(), which would replace the body with a parsed object.
// type '*/*' keeps a body with an unexpected Content-Type a Buffer, so it fails the signature
// check instead of arriving as undefined.
const raw = express.raw({ type: '*/*' });
app.post('/api/webhooks/stripe', raw, stripeWebhook);
app.post('/api/webhooks/primer', raw, primerWebhook);

app.use(express.json());

const root = path.dirname(fileURLToPath(import.meta.url));
app.use(express.static(path.join(root, '..', 'public')));
// The browser imports Primer's loader from the npm package instead of a CDN.
const primerJsDir = path.dirname(
  createRequire(import.meta.url).resolve('@primer-io/primer-js'),
);
app.use('/vendor/primer-js', express.static(primerJsDir));

// Input from the browser is untrusted. Ids go into Stripe and Primer requests.
const requireId = (value, prefix, name) => {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]+$/.test(value) ||
    !value.startsWith(prefix)
  ) {
    throw new HttpError(400, `${name} is invalid.`);
  }
  return value;
};
const requireOrderId = (value) => {
  if (!isOrderId(value)) throw new HttpError(400, 'orderId is invalid.');
  return value;
};
const requireEmail = (value) => {
  if (
    typeof value !== 'string' ||
    value.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
  ) {
    throw new HttpError(400, 'A valid email is required.');
  }
  return value;
};

// Step 1. Preview the first invoice. Stripe prices it (tax and proration included), and nothing
// is created in Stripe: no customer, subscription or invoice. The price comes from config,
// never from the browser. The order id is ours, made now because there is no Stripe id yet.
app.post('/api/subscribe', async (req, res) => {
  requireEmail(req.body?.email);
  const preview = await billing.previewFirstInvoice();
  const orderId = `order_${randomUUID()}`;
  console.log(
    'invoice previewed',
    orderId,
    preview.amountDue,
    preview.currency,
  );
  res.json({
    orderId,
    amountDue: preview.amountDue,
    currency: preview.currency,
  });
});

// Step 2. Client session for the first payment. The server previews again, so the amount is
// Stripe's and not the browser's. The Primer customerId is `cust_` plus the order's uuid; once
// the payment is authorized it is also stored on the Stripe customer as primer_customer_id.
app.post('/api/client-session', async (req, res) => {
  const orderId = requireOrderId(req.body?.orderId);
  const email = requireEmail(req.body?.email);
  await checkOrderLookup(orderId);
  const preview = await billing.previewFirstInvoice();

  const session = await primer.createClientSession({
    orderId,
    customerId: customerIdForOrder(orderId),
    email,
    amount: preview.amountDue,
    currency: preview.currency,
    priceId: preview.priceId,
    description: preview.description,
    signupFlow: SIGNUP_FLOW,
  });
  res.json({
    clientToken: session.clientToken,
    amount: preview.amountDue,
    currency: preview.currency,
    orderId,
  });
});

// Step 3. The shopper paid: Primer authorized the card and vaulted it. Create the Stripe
// customer and subscription, capture the payment and report it.
app.post('/api/payment-complete', async (req, res) => {
  const orderId = requireOrderId(req.body?.orderId);
  const primerPaymentId = requireId(
    req.body?.primerPaymentId,
    '',
    'primerPaymentId',
  );
  try {
    res.json(await completeFirstPayment(orderId, primerPaymentId));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // The shopper has already paid in Primer, so the generic "please try again" would send them
    // back to pay twice. Any failure here says the payment may have been taken.
    console.error(
      'STRANDED? Primer payment',
      primerPaymentId,
      'order',
      orderId,
      err.message,
      JSON.stringify(err.body || err.raw || {}),
    );
    throw new HttpError(
      502,
      `Payment ${primerPaymentId} may have been taken but could not be confirmed. Do not pay again; check with the merchant.`,
    );
  }
});

// Upstream error bodies can hold details the browser must not see, so they are only logged.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  // HttpError, or a 4xx from the body parser (malformed JSON, body too large).
  if (err instanceof HttpError || err.expose)
    return res.status(err.status).json({ error: err.message });
  console.error(
    req.method,
    req.path,
    'failed:',
    err.message,
    JSON.stringify(err.body || err.raw || {}),
  );
  res.status(502).json({ error: 'Something went wrong. Please try again.' });
});
