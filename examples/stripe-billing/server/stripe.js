// Stripe Billing with third-party payment processing:
// https://docs.stripe.com/billing/subscriptions/third-party-payment-processing
import Stripe from 'stripe';
import { config } from './config.js';

// Pinned so an SDK upgrade can't change the API version under you.
// Short timeout and one retry: a hung Stripe call would stall the renewal.
export const stripe = new Stripe(config.stripeSecretKey, {
  apiVersion: '2026-10-28.endive',
  timeout: 10_000,
  maxNetworkRetries: 1,
});

// Metadata key on the custom payment method that holds the Primer vaulted token.
export const PRIMER_TOKEN_KEY = 'primer_payment_method_token';

// Sign-up writes (test clock, customer, payment method, subscription, report) are keyed on the
// Primer payment id (`recordReportedAttempt` on invoice and attempt), so the browser, a webhook
// and a redelivery can all complete the same payment safely. Stripe keeps a key for 24 hours.
// The metadata markers are not keyed.
// An empty part would give keys like `cpm:undefined` that collide across customers, so refuse it.
const idem = (prefix, ...parts) => {
  if (parts.some((part) => part === undefined || part === null || part === ''))
    throw new Error(`Empty idempotency key part for ${prefix}`);
  return { idempotencyKey: [prefix, ...parts].join(':') };
};

// In our testing, Stripe returned 429 for writes to a test clock's objects while the clock
// advanced. This is observed, not documented. Only test clocks lock, so production never takes
// this path. Wait for the clock, then retry once. `write`
// builds the request, so the retry carries the same idempotency key.
export async function whenClockIdle(write) {
  try {
    return await write();
  } catch (err) {
    const clockId =
      err?.statusCode === 429 &&
      /test clock advancement/i.test(err.message) &&
      err.message.match(/clock_[A-Za-z0-9]+/)?.[0];
    if (!clockId) throw err;
    console.log(
      'test clock',
      clockId,
      'is advancing, waiting to retry the write',
    );
    const deadline = Date.now() + 90_000;
    for (;;) {
      const clock = await stripe.testHelpers.testClocks.retrieve(clockId);
      if (clock.status === 'ready') break;
      if (clock.status === 'internal_failure' || Date.now() > deadline)
        throw err;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return write();
  }
}

const idOf = (value) => (typeof value === 'string' ? value : value?.id);

// Accounts with Billing automations (which this integration needs) can't attach an existing
// customer to a test clock, so the customer is created on the clock. The clock is created after
// the first payment is authorized, like everything else in Stripe. frozen_time is the Primer
// payment time, so every run for one payment sends identical parameters to the keyed request.
async function createTestClock(primerPaymentId, at) {
  const clock = await stripe.testHelpers.testClocks.create(
    {
      frozen_time: at,
      name: 'Primer Stripe Billing example',
    },
    idem('clock', primerPaymentId),
  );
  return clock.id;
}

// The subscription is previewed and created from the same items, so the preview's amount_due is
// what the subscription's first invoice will ask for. The price comes from config, never the
// browser. Anything else that changes the amount (a discount, a quantity, a tax address) belongs
// here too, so the preview and the subscription cannot drift apart.
const subscriptionItems = (priceId) => [{ price: priceId }];

// What the first invoice will cost, without creating a customer, subscription or invoice. Its
// amount_due includes tax and proration, and is what Primer must charge.
export async function previewFirstInvoice() {
  const preview = await stripe.invoices.createPreview({
    subscription_details: { items: subscriptionItems(config.stripePriceId) },
  });
  return {
    priceId: config.stripePriceId,
    amountDue: preview.amount_due, // minor units, passed to Primer unchanged
    currency: preview.currency.toUpperCase(), // Stripe is lowercase, Primer is uppercase
    description: preview.lines.data[0]?.description || 'Subscription',
  };
}

// The Stripe customer is created only after Primer authorized the first payment. The Primer
// customer id is kept in metadata, because renewals send it to Primer with the vaulted token.
// Keyed on the Primer payment id, so the browser route and the Primer webhook create one customer.
// The key lasts 24 hours, so primer_order_id lets a later run find the customer instead.
export async function createCustomer({
  email,
  primerCustomerId,
  primerOrderId,
  primerPaymentId,
  at,
}) {
  return stripe.customers.create(
    {
      email,
      metadata: {
        primer_customer_id: primerCustomerId,
        primer_order_id: primerOrderId,
        primer_payment_id: primerPaymentId,
      },
      ...(config.stripeUseTestClock && {
        test_clock: await createTestClock(primerPaymentId, at),
      }),
    },
    idem('customer', primerPaymentId),
  );
}

// The customers a sign-up already created for this order. Customer search can lag a minute or so
// behind a write, so this backs up the idempotency keys and does not replace them. orderId is
// checked against a strict pattern by the caller, so it is safe in the query.
export async function findCustomersForOrder(orderId) {
  const found = await stripe.customers.search({
    query: `metadata['primer_order_id']:'${orderId}'`,
    limit: 10,
  });
  return found.data;
}

// Keeps the first invoice and the payment that owns the sign-up on the customer. latest_invoice
// turns into the renewal invoice after the first renewal, and a customer reused after a run died
// before creating its subscription still names the earlier payment. Same values on every run.
export function recordFirstInvoice(customerId, invoiceId, primerPaymentId) {
  return stripe.customers.update(customerId, {
    metadata: {
      primer_first_invoice_id: invoiceId,
      primer_payment_id: primerPaymentId,
    },
  });
}

// The invoice that opened the subscription. Customers made before primer_first_invoice_id
// existed fall back to the subscription's own subscription_create invoice.
export async function firstInvoiceIdFor(customer, subscription) {
  if (customer.metadata?.primer_first_invoice_id)
    return customer.metadata.primer_first_invoice_id;
  const invoices = await stripe.invoices.list({
    subscription: subscription.id,
    limit: 100,
  });
  return (
    invoices.data.find((i) => i.billing_reason === 'subscription_create')?.id ||
    null
  );
}

// The subscription created for a customer, with its latest invoice, or null.
export async function findSubscriptionForCustomer(customerId) {
  const found = await stripe.subscriptions.list({
    customer: customerId,
    status: 'all',
    limit: 1,
    expand: ['data.latest_invoice'],
  });
  return found.data[0] || null;
}

// Same inputs as the preview. payment_behavior default_incomplete leaves an open invoice, which
// the first payment report then pays. The custom payment method is the default from the start,
// so Stripe asks us to collect each renewal rather than trying to collect it itself.
export async function createSubscription({
  customerId,
  paymentMethodId,
  priceId,
  primerPaymentId,
}) {
  const subscription = await stripe.subscriptions.create(
    {
      customer: customerId,
      items: subscriptionItems(priceId),
      default_payment_method: paymentMethodId,
      payment_behavior: 'default_incomplete',
      expand: ['latest_invoice'],
    },
    idem('subscription', primerPaymentId),
  );
  return { subscription, invoice: subscription.latest_invoice };
}

// Creates the custom payment method holding the Primer token and attaches it to the customer.
export async function attachPrimerPaymentMethod({
  customerId,
  primerToken,
  card,
  primerPaymentId,
}) {
  const paymentMethod = await stripe.paymentMethods.create(
    {
      type: 'custom',
      custom: { type: config.stripeCpmTypeId },
      metadata: {
        [PRIMER_TOKEN_KEY]: primerToken,
        // For your own UI. Never put a full card number here.
        card_last4: String(card.last4Digits || ''),
        card_network: String(card.network || ''),
        card_expiry: `${card.expirationMonth || ''}/${card.expirationYear || ''}`,
      },
    },
    idem('cpm', primerPaymentId),
  );
  await stripe.paymentMethods.attach(
    paymentMethod.id,
    { customer: customerId },
    idem('attach-pm', primerPaymentId),
  );
  return paymentMethod;
}

// Reports the first payment and attaches it to the invoice, which pays the invoice and
// activates the subscription. It must happen within 23 hours of creating the subscription, which
// the sign-up does in the same request.
export async function reportFirstPayment({
  invoiceId,
  customerId,
  paymentMethodId,
  amount,
  currency,
  primerPaymentId,
  at,
}) {
  const paymentRecord = await stripe.paymentRecords.reportPayment(
    {
      amount_requested: { value: amount, currency: currency.toLowerCase() },
      payment_method_details: { payment_method: paymentMethodId },
      customer_details: { customer: customerId },
      initiated_at: at,
      customer_presence: 'on_session',
      processor_details: {
        type: 'custom',
        custom: { payment_reference: primerPaymentId },
      },
      outcome: 'guaranteed',
      guaranteed: { guaranteed_at: at },
    },
    idem('report', primerPaymentId),
  );
  await stripe.invoices.attachPayment(
    invoiceId,
    { payment_record: paymentRecord.id },
    idem('attach', primerPaymentId),
  );
}

// Reports a renewal attempt. If the invoice already has a payment record (an earlier failed
// attempt), the new attempt goes on that record, so the invoice shows one payment with its
// attempt history instead of a row of separate records.
export async function reportRenewalAttempt({
  invoice,
  paymentMethodId,
  amount,
  currency,
  primerPaymentId,
  succeeded,
  at,
}) {
  const outcome = succeeded
    ? { outcome: 'guaranteed', guaranteed: { guaranteed_at: at } }
    : { outcome: 'failed', failed: { failed_at: at } };

  const existing = await stripe.invoicePayments.list({
    invoice: invoice.id,
    payment: { type: 'payment_record' },
  });

  if (existing.data.length > 0) {
    const recordId = idOf(existing.data[0].payment.payment_record);
    // Two PAYMENT.STATUS deliveries for one payment can arrive together.
    if (await recordHasPayment(recordId, primerPaymentId)) return;
    // The record id is the first argument, not part of the params.
    await stripe.paymentRecords.reportPaymentAttempt(
      recordId,
      {
        initiated_at: at,
        // The attempt report has no processor_details, so this is how we recognize it later.
        metadata: { primer_payment_id: primerPaymentId },
        payment_method_details: { payment_method: paymentMethodId },
        ...outcome,
      },
      idem('attempt', primerPaymentId),
    );
    return;
  }

  const paymentRecord = await stripe.paymentRecords.reportPayment(
    {
      amount_requested: { value: amount, currency: currency.toLowerCase() },
      payment_method_details: { payment_method: paymentMethodId },
      customer_details: { customer: idOf(invoice.customer) },
      initiated_at: at,
      customer_presence: 'off_session',
      processor_details: {
        type: 'custom',
        custom: { payment_reference: primerPaymentId },
      },
      ...outcome,
    },
    idem('report', primerPaymentId),
  );
  await stripe.invoices.attachPayment(
    invoice.id,
    { payment_record: paymentRecord.id },
    idem('attach', primerPaymentId),
  );
}

// A payment record holds the payment that opened it as its payment_reference. Later attempts
// carry primer_payment_id in their metadata.
async function recordHasPayment(recordId, primerPaymentId) {
  const record = await stripe.paymentRecords.retrieve(recordId);
  if (record.processor_details?.custom?.payment_reference === primerPaymentId)
    return true;
  const attempts = await stripe.paymentAttemptRecords.list({
    payment_record: recordId,
    limit: 100,
  });
  return attempts.data.some(
    (a) => a.metadata?.primer_payment_id === primerPaymentId,
  );
}

// Whether this Primer payment was already reported on the invoice, as a record or an attempt.
export async function isPaymentReported(invoiceId, primerPaymentId) {
  const payments = await stripe.invoicePayments.list({
    invoice: invoiceId,
    payment: { type: 'payment_record' },
  });
  for (const row of payments.data) {
    const recordId = idOf(row.payment.payment_record);
    if (recordId && (await recordHasPayment(recordId, primerPaymentId)))
      return true;
  }
  return false;
}

// Stripe's retry automations can't see why a payment declined, so stamp the classification on
// the invoice before reporting the failure. The automations branch on it: a hard decline
// triggers the merchant's Stripe Billing automation, a soft one follows the retry schedule.
export function stampDeclineClassification(
  invoiceId,
  { classification, code },
) {
  return stripe.invoices.update(invoiceId, {
    metadata: {
      primer_decline_classification: classification,
      primer_decline_code: code || '',
      primer_last_attempt_at: new Date().toISOString(),
    },
  });
}

// Primer answered PENDING. This marker stops a later event from charging the invoice again
// while the payment is in flight. The Stripe event id is kept so the replay guard in
// renewal.js still matches that event once the payment settles.
export function markPendingPayment(invoiceId, primerPaymentId, eventId) {
  return stripe.invoices.update(invoiceId, {
    metadata: {
      primer_pending_payment_id: primerPaymentId,
      primer_pending_event_id: eventId,
    },
  });
}

// Written once Primer has taken the money and before it is reported to Stripe. If the report
// fails the invoice stays open, and this marker keeps blocking a second charge.
export function markChargedPayment(invoiceId, primerPaymentId) {
  return stripe.invoices.update(invoiceId, {
    metadata: { primer_charged_payment_id: primerPaymentId },
  });
}

// Advances the attempt counter that keys Primer's idempotency. Call it only after the outcome
// reached Stripe: until then the same key must keep being refused as a duplicate.
// `clear` lists markers to unset in the same write (Stripe unsets a key set to '').
export async function recordReportedAttempt(
  invoiceId,
  attempt,
  eventId,
  clear = [],
) {
  try {
    await stripe.invoices.update(
      invoiceId,
      {
        metadata: {
          primer_reported_attempts: String(attempt + 1),
          // Tells a replay of this event apart from the next scheduled retry.
          primer_reported_event_id: eventId,
          ...Object.fromEntries(clear.map((key) => [key, ''])),
        },
      },
      idem('reported', invoiceId, attempt),
    );
  } catch (err) {
    // Same key, different parameters: another caller recorded this attempt first.
    if (isIdempotencyError(err) && (await alreadySettled(invoiceId, attempt)))
      return;
    throw err;
  }
}

export const isIdempotencyError = (err) =>
  err?.type === 'StripeIdempotencyError';

// Whether a failed report only lost a race with a caller that already finished the job. A failed
// check counts as no, so the caller still has the original error and the payment id to report.
export async function settledByAnotherCaller(err, invoiceId, attempt) {
  if (!isIdempotencyError(err)) return false;
  try {
    return await alreadySettled(invoiceId, attempt);
  } catch (checkErr) {
    console.error('could not check invoice', invoiceId, checkErr.message);
    return false;
  }
}

export const strandedRenewal = (paymentId, invoiceId, attempt) =>
  `STRANDED renewal ${paymentId} for invoice ${invoiceId}: report it in Stripe by hand, then clear primer_pending_payment_id and primer_pending_event_id and set primer_reported_attempts to ${attempt + 1}.`;

// True when the invoice is paid or its attempt counter has moved past `attempt`:
// whatever raced this call has finished the job.
export async function alreadySettled(invoiceId, attempt) {
  const invoice = await stripe.invoices.retrieve(invoiceId);
  return (
    invoice.status === 'paid' ||
    Number(invoice.metadata?.primer_reported_attempts || 0) > attempt
  );
}

export const invoiceSubscriptionId = (invoice) =>
  idOf(invoice.parent?.subscription_details?.subscription);

// The payment method to charge for an invoice. invoice.default_payment_method is usually null,
// because setting the default on the subscription doesn't copy it down. Stripe resolves
// invoice, then subscription, then customer, so do the same.
export async function resolveInvoicePaymentMethod(invoice) {
  const invoicePm = idOf(invoice.default_payment_method);
  if (invoicePm) return stripe.paymentMethods.retrieve(invoicePm);

  const subscriptionId = invoiceSubscriptionId(invoice);
  if (subscriptionId) {
    const sub = await stripe.subscriptions.retrieve(subscriptionId);
    const subPm = idOf(sub.default_payment_method);
    if (subPm) return stripe.paymentMethods.retrieve(subPm);
  }

  const customer = await stripe.customers.retrieve(idOf(invoice.customer));
  const customerPm = idOf(customer.invoice_settings?.default_payment_method);
  return customerPm ? stripe.paymentMethods.retrieve(customerPm) : null;
}

// The customer id Primer holds the vaulted token under. Sign-up stores it on the Stripe customer
// as primer_customer_id. A subscription created before that change was vaulted under the Stripe
// customer id, so that is the fallback.
export async function primerCustomerIdFor(invoice) {
  const stripeCustomerId = idOf(invoice.customer);
  const customer =
    typeof invoice.customer === 'object' && invoice.customer
      ? invoice.customer
      : await stripe.customers.retrieve(stripeCustomerId);
  return customer.metadata?.primer_customer_id || stripeCustomerId;
}
