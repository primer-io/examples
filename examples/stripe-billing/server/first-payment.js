// The first payment. The shopper paid in Primer Checkout, which authorized the card and vaulted
// it. Nothing exists in Stripe yet. This creates the customer and subscription, captures the
// payment and reports it, so the invoice is paid and the subscription is active.
//
// What to create comes from the Primer payment's metadata, set by the server when it made the
// client session, never from the browser. Two callers can get here for one payment: the browser
// (POST /api/payment-complete) and Primer's PAYMENT.STATUS webhook. Every Stripe write is keyed
// on the Primer payment id, and a run already in progress in this process is shared. Stripe
// forgets a key after 24 hours and Primer sends a status event per change, so a run can also
// repeat days later. Each run therefore looks for the order's customer and subscription first,
// and an order with two payments completes only the earliest one.
import { config } from './config.js';
import { HttpError } from './http-error.js';
import * as primer from './primer.js';
import * as billing from './stripe.js';

// Tells this flow's payments apart from any other payment on the Primer account.
export const SIGNUP_FLOW = 'customer-after-cit';

// Our own ids, made before the shopper pays: `order_<uuid>` and `cust_<same uuid>`.
const ORDER_ID = /^order_[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const isOrderId = (value) =>
  typeof value === 'string' && ORDER_ID.test(value);
export const customerIdForOrder = (orderId) =>
  `cust_${orderId.slice('order_'.length)}`;

// Whether a payment was made by this example's client session. The server set both values.
export const isThisFlow = (payment) =>
  payment?.metadata?.signupFlow === SIGNUP_FLOW &&
  payment.metadata.stripePriceId === config.stripePriceId;

// Stripe keeps an idempotency key for 24 hours. Past that, a first run for a payment that has no
// subscription yet could not be told apart from a repeat, so it is not completed here.
const MAX_PAYMENT_AGE_SECONDS = 23 * 3600;

const idOf = (value) => (typeof value === 'string' ? value : value?.id);
const classOf = (payment) => primer.classifyPayment(payment).classification;

const inFlight = new Map();

// Returns { outcome: 'ACTIVE' | 'PENDING' | 'DECLINED', subscriptionStatus, message? }.
// Throws an HttpError whose message is safe to show the shopper.
export async function completeFirstPayment(orderId, primerPaymentId) {
  if (!isOrderId(orderId)) throw new HttpError(400, 'orderId is invalid.');
  const payment = await primer.getPayment(primerPaymentId);
  const verdict = primer.classifyPayment(payment);

  if (verdict.classification === 'unknown') {
    // Not a payment we understand, so it can't be checked against the order either. Report
    // nothing, and don't invite a retry: the shopper may have been charged.
    throw new HttpError(
      502,
      `Payment ${primerPaymentId} has status ${payment?.status || 'missing'}; check the Primer dashboard. Do not pay again.`,
    );
  }

  // The payment id and the order id both come from the browser. Check that they belong together
  // before joining a run another caller started, so a wrong pair never gets its result.
  const mismatch = [
    payment.orderId !== orderId && 'orderId',
    payment.customerId !== customerIdForOrder(orderId) && 'customerId',
    payment.metadata?.signupFlow !== SIGNUP_FLOW && 'signupFlow',
  ].filter(Boolean);
  if (mismatch.length > 0) {
    console.error(
      'payment does not match order',
      primerPaymentId,
      orderId,
      mismatch.join(','),
    );
    throw new HttpError(400, 'This payment does not match the order.');
  }

  const running = inFlight.get(payment.id);
  if (running) return running;
  const run = complete(orderId, payment, verdict).finally(() =>
    inFlight.delete(payment.id),
  );
  inFlight.set(payment.id, run);
  return run;
}

async function complete(orderId, payment, verdict) {
  if (verdict.classification === 'pending') {
    // Not an outcome yet. The PAYMENT.STATUS webhook finishes the work.
    console.log('first payment pending, nothing created', payment.id, orderId);
    return {
      outcome: 'PENDING',
      subscriptionStatus: null,
      message:
        'Your payment is still processing. Do not pay again; the subscription is created when it completes.',
    };
  }

  // A declined first payment leaves nothing in Stripe: there is no customer, subscription or
  // invoice to clean up. The shopper is on the page and can try another card.
  if (verdict.classification !== 'approved') {
    console.log(
      'first payment declined',
      payment.id,
      orderId,
      verdict.classification,
      verdict.code,
    );
    return {
      outcome: 'DECLINED',
      subscriptionStatus: null,
      message: 'The payment was declined. Try another card.',
    };
  }

  // From here Primer has the money. Any failure must say so: a generic "try again" sends a
  // charged shopper back to pay a second time.

  // One order, one subscription. If the shopper paid twice (a page that mounted checkout again),
  // the earliest payment wins and the others are released.
  let earliest;
  try {
    earliest = await isEarliestPayment(payment);
  } catch (err) {
    // A key without transactions:read can't tell whether the order has another payment, so
    // treat it as a mismatch and give the money back rather than risk two subscriptions.
    if (err instanceof primer.PrimerError && [401, 403].includes(err.status)) {
      console.error(
        `first payment ${payment.id} for order ${orderId}: listing the order's payments was refused (${err.status}). Check that the API key has transactions:read. Releasing the payment.`,
      );
      await releaseAndFail(
        payment,
        'Order lookup not permitted for this API key',
        'Your payment could not be verified, so it was released. Try again later.',
      );
    }
    // Anything else is transient. Carry on: the customer lookup below still stops a second
    // subscription for the order.
    console.error(
      `order lookup for ${orderId} failed, continuing:`,
      err.message,
    );
    earliest = true;
  }
  if (!earliest) {
    console.error(
      `first payment ${payment.id} for order ${orderId}: the order has an earlier payment; releasing this one`,
    );
    await releaseAndFail(
      payment,
      'Order already paid by another payment',
      'This order was already paid, so this second payment was released. You were not charged twice.',
    );
  }

  const existing = await findExisting(orderId);
  if (existing?.subscription) {
    const { subscription } = existing;
    // A canceled sign-up (for instance after a price mismatch) is not "already paid". Say what
    // happened, and check it before the payment id, which would otherwise always differ.
    if (['canceled', 'incomplete_expired'].includes(subscription.status)) {
      console.error(
        `first payment ${payment.id} for order ${orderId}: subscription ${subscription.id} is ${subscription.status}; releasing this payment`,
      );
      await releaseAndFail(
        payment,
        `Sign-up was ${subscription.status}`,
        'This sign-up was canceled, so the payment was released. Start again from the subscribe page.',
      );
    }
    // The subscription belongs to the payment that created it. Another approved payment for the
    // order (a pending one that authorized after the winner finished) is released, not applied.
    if (existing.customer.metadata?.primer_payment_id !== payment.id) {
      console.error(
        `first payment ${payment.id} for order ${orderId}: subscription ${subscription.id} was created for payment ${existing.customer.metadata?.primer_payment_id}; releasing this one`,
      );
      await releaseAndFail(
        payment,
        'Order already paid by another payment',
        'This order was already paid, so this second payment was released. You were not charged twice.',
      );
    }
    if (['active', 'trialing'].includes(subscription.status)) {
      console.log(
        'first payment already completed',
        payment.id,
        orderId,
        subscription.id,
      );
      return {
        outcome: 'ACTIVE',
        subscriptionStatus: subscription.status,
        subscriptionId: subscription.id,
        customerId: existing.customer.id,
        invoiceId: await billing.firstInvoiceIdFor(
          existing.customer,
          subscription,
        ),
      };
    }
    if (subscription.status !== 'incomplete') {
      console.error(
        `STRANDED first payment ${payment.id} for order ${orderId}: subscription ${subscription.id} is ${subscription.status}. Refund the payment in Primer, or restart the sign-up by hand.`,
      );
      throw new HttpError(
        409,
        `Payment ${payment.id} cannot be applied: the subscription is ${subscription.status}. Do not pay again; contact us to get a refund.`,
      );
    }
  } else {
    // Only an order with no subscription yet is checked against the current price. A late status
    // event for an active subscription must not fail on a price that changed since.
    // The price in the config changed between the client session and now: this payment was made
    // for the old price, so release it instead of subscribing to a different one.
    if (!isThisFlow(payment)) {
      console.error(
        `first payment ${payment.id} for order ${orderId} was made for price ${payment.metadata?.stripePriceId}, but STRIPE_PRICE_ID is ${config.stripePriceId}; releasing it`,
      );
      await releaseAndFail(
        payment,
        'Price changed after the checkout started',
        'The price changed while you were paying, so the payment was released. Try again.',
      );
    }
    if (
      Date.now() / 1000 - primer.paymentTime(payment) >
      MAX_PAYMENT_AGE_SECONDS
    ) {
      console.error(
        `STRANDED first payment ${payment.id} for order ${orderId}: approved more than 23 hours ago and has no subscription, so it is not completed automatically. Refund it in Primer, or create the subscription by hand.`,
      );
      throw new HttpError(
        409,
        `Payment ${payment.id} is too old to complete. Do not pay again; contact us to get a refund.`,
      );
    }
  }

  const progress = { subscription: null };
  try {
    return await createAndCapture(payment, existing, progress);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.error(
      `first payment ${payment.id} for order ${orderId} failed:`,
      err.message,
    );
    // Before the subscription exists there is nothing to finish by hand, so give the money back:
    // cancel an authorization, or refund a payment that was already captured.
    if (!progress.subscription) {
      if (await releaseOrLog(payment, 'Sign-up could not be completed')) {
        throw new HttpError(
          502,
          'Your payment could not be completed, so it was canceled or refunded. Try again.',
        );
      }
    }
    // Nothing retries this. Repeating it with the same Stripe idempotency keys can't help:
    // Stripe saves the response to a key, 500s included, and replays it for at least 24 hours
    // (https://docs.stripe.com/api/idempotent_requests). A person has to finish it.
    if (progress.subscription) {
      const deadline = new Date(
        (progress.subscription.created + 23 * 3600) * 1000,
      ).toISOString();
      console.error(
        `STRANDED first payment ${payment.id} for order ${orderId}: subscription ${progress.subscription.id} exists. Capture the payment if it is still AUTHORIZED, report it to Stripe by hand before ${deadline}, or refund it in Primer and cancel the subscription.`,
      );
    } else {
      console.error(
        `STRANDED first payment ${payment.id} for order ${orderId}: Stripe has no subscription. Cancel or refund the payment in Primer, or create the subscription by hand.`,
      );
    }
    throw new HttpError(
      502,
      `Your payment ${payment.id} was taken but could not be confirmed with Stripe yet. Do not pay again; the merchant will confirm it.`,
    );
  }
}

// Called before a client session is made. Completion needs to list the order's payments, so a key
// without transactions:read would only be found out after the shopper paid. Refuse early. Any
// other failure is transient: log it and carry on.
export async function checkOrderLookup(orderId) {
  try {
    await primer.listPaymentsForOrder(orderId);
  } catch (err) {
    if (err instanceof primer.PrimerError && [401, 403].includes(err.status)) {
      console.error(
        `listing payments for ${orderId} was refused (${err.status}): check that the API key has transactions:read`,
      );
      throw new HttpError(
        503,
        'Payment lookup is not permitted for this API key. Check transactions:read.',
      );
    }
    console.error('order lookup check failed, continuing:', err.message);
  }
}

// Whether this is the first live (approved or pending) payment Primer has for the order.
async function isEarliestPayment(payment) {
  const all = await primer.listPaymentsForOrder(payment.orderId);
  if (!all.some((p) => p.id === payment.id)) all.push(payment);
  // An approved payment beats a pending one whatever their dates: a 3DS challenge the shopper
  // walked away from stays PENDING, and must not outrank the retry that was authorized.
  const rank = (p) => (classOf(p) === 'approved' ? 0 : 1);
  const live = all
    .filter((p) => ['approved', 'pending'].includes(classOf(p)))
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        primer.paymentTime(a) - primer.paymentTime(b) ||
        String(a.id).localeCompare(String(b.id)),
    );
  return live[0]?.id === payment.id;
}

// The customer an earlier run created for this order, with its subscription if that run got as
// far as creating one. A run that failed between creating the customer and the subscription
// leaves a customer with none, so prefer a customer that has a subscription and otherwise reuse
// the orphan. Null when there is no customer.
async function findExisting(orderId) {
  const customers = await billing.findCustomersForOrder(orderId);
  let orphan = null;
  for (const customer of customers) {
    const subscription = await billing.findSubscriptionForCustomer(customer.id);
    if (subscription) return { customer, subscription };
    orphan ??= { customer, subscription: null };
  }
  return orphan;
}

async function createAndCapture(payment, existing, progress) {
  let customerId = existing?.customer.id;
  let subscription = existing?.subscription;
  let paymentMethodId = idOf(subscription?.default_payment_method);

  if (!subscription) {
    // Without vaulting there is no token to charge at renewal, so the payment can't become a
    // subscription. Release it rather than keep money for something that won't be delivered.
    if (payment.paymentMethod?.isVaulted !== true) {
      console.error(
        `first payment ${payment.id} approved but not vaulted, order ${payment.orderId}: check vaultOnSuccess and customerId on the client session.`,
      );
      await releaseAndFail(
        payment,
        'Card was not saved',
        'The card could not be saved, so the payment was released. Try again.',
      );
    }

    // Renewals charge the multi-use token from the payment-instruments list.
    let vaulted = await primer.findVaultedToken(
      payment.customerId,
      payment.paymentMethod,
    );
    if (!vaulted) {
      // The payment is vaulted, so fall back to its own token rather than leave a charged
      // customer without a saved card. This assumes the token on a vaulted payment is
      // multi-use; if it is not, renewals will fail.
      console.error(
        'no unique vaulted instrument for payment',
        payment.id,
        '- using the payment token. This assumes it is multi-use; if it is not, renewals will fail.',
      );
      vaulted = {
        token: payment.paymentMethod.paymentMethodToken,
        card: payment.paymentMethod.paymentMethodData || {},
      };
    }
    if (!vaulted.token)
      throw new Error('Primer returned no payment method token');

    if (!customerId) {
      customerId = (
        await billing.createCustomer({
          email: payment.metadata.email,
          primerCustomerId: payment.customerId,
          primerOrderId: payment.orderId,
          primerPaymentId: payment.id,
          at: primer.paymentTime(payment),
        })
      ).id;
    }
    paymentMethodId = (
      await billing.attachPrimerPaymentMethod({
        customerId,
        primerToken: vaulted.token,
        card: vaulted.card,
        primerPaymentId: payment.id,
      })
    ).id;
    subscription = (
      await billing.createSubscription({
        customerId,
        paymentMethodId,
        priceId: payment.metadata.stripePriceId,
        primerPaymentId: payment.id,
      })
    ).subscription;
  }
  progress.subscription = subscription;
  const invoice = subscription.latest_invoice;
  // latest_invoice becomes the renewal invoice after the first renewal, so keep the first one.
  await billing.recordFirstInvoice(customerId, invoice.id, payment.id);

  // The price can change between the preview and now. Never take more or less than the shopper
  // agreed to: drop the subscription, then release the payment.
  if (
    invoice.amount_due !== payment.amount ||
    invoice.currency.toUpperCase() !==
      String(payment.currencyCode).toUpperCase()
  ) {
    console.error(
      `first payment ${payment.id}: invoice ${invoice.id} is ${invoice.amount_due} ${invoice.currency} but the payment is ${payment.amount} ${payment.currencyCode}, so subscription ${subscription.id} will be canceled and then the payment released`,
    );
    // Cancel first, and release the money only once the cancel worked. If the cancel fails, a
    // live subscription would remain with its payment given back, so keep the payment and let a
    // person sort out both.
    try {
      await billing.stripe.subscriptions.cancel(subscription.id);
    } catch (err) {
      console.error(
        `STRANDED first payment ${payment.id} for order ${payment.orderId}: could not cancel subscription ${subscription.id} (${err.message}). Cancel it in Stripe by hand, then cancel or refund the payment in Primer. The payment was not released.`,
      );
      throw new HttpError(
        502,
        `Your payment ${payment.id} was taken but could not be released yet. Do not pay again; the merchant will refund it.`,
      );
    }
    await releaseAndFail(
      payment,
      'Amount changed after the preview',
      'The price changed while you were paying, so the payment was released. Try again.',
    );
  }

  // A Workflow that captures by itself leaves the payment SETTLING or SETTLED already.
  if (payment.status === 'AUTHORIZED') await capture(payment);

  try {
    await billing.reportFirstPayment({
      invoiceId: invoice.id,
      customerId,
      paymentMethodId,
      amount: invoice.amount_due,
      currency: invoice.currency,
      primerPaymentId: payment.id,
      at: primer.paymentTime(payment),
    });
  } catch (err) {
    // Another caller reporting the same payment with the same keys. Done if it is reported.
    if (
      !billing.isIdempotencyError(err) ||
      !(await billing.isPaymentReported(invoice.id, payment.id))
    )
      throw err;
    console.log('first payment already reported', payment.id);
  }

  // Best effort: the payment is reported, so a failed read must not turn into an error.
  // Say ACTIVE only for a status we read and know is live.
  let status = null;
  try {
    status = (await billing.stripe.subscriptions.retrieve(subscription.id))
      .status;
  } catch (err) {
    console.error('could not read subscription after reporting', err.message);
  }
  console.log(
    'first payment reported',
    payment.orderId,
    'subscription',
    subscription.id,
    status,
  );
  const ids = {
    subscriptionId: subscription.id,
    customerId,
    invoiceId: invoice.id,
  };
  if (status === 'active' || status === 'trialing')
    return { outcome: 'ACTIVE', subscriptionStatus: status, ...ids };
  return {
    outcome: 'PENDING',
    subscriptionStatus: status,
    message: `Your payment ${payment.id} was reported to Stripe, but the subscription is not confirmed active yet. Do not pay again.`,
    ...ids,
  };
}

// Captures the authorized amount in full. Primer refuses a second capture with the same
// idempotency key, which only means the first one was sent: it is success only if the payment
// now shows SETTLING or SETTLED.
async function capture(payment) {
  try {
    await primer.capturePayment(payment.id, payment.amount);
  } catch (err) {
    console.error('capture of payment', payment.id, 'failed:', err.message);
    if (!primer.isDuplicateRequest(err)) throw err;
    const latest = await primer.getPayment(payment.id);
    if (!['SETTLING', 'SETTLED'].includes(latest?.status)) {
      console.error(
        `first payment ${payment.id}: a capture was already sent but the payment is ${latest?.status}, so it is not reported to Stripe. Check it in Primer.`,
      );
      throw new HttpError(
        502,
        `Your payment ${payment.id} could not be captured yet. Do not pay again; the merchant will confirm it.`,
      );
    }
    console.log('first payment already captured', payment.id);
  }
}

// Gives the money back: cancels an authorization, or refunds a payment that was already
// captured (a Workflow that captures by itself). A duplicate-key refusal means an earlier call
// was sent, so it counts as done only if the payment now shows the release.
async function release(payment, reason) {
  const authorized = payment.status === 'AUTHORIZED';
  try {
    if (authorized) await primer.cancelPayment(payment.id, reason);
    else await primer.refundPayment(payment.id, payment.amount, reason);
  } catch (err) {
    if (!primer.isDuplicateRequest(err)) throw err;
    console.error('release of payment', payment.id, 'refused:', err.message);
    const latest = await primer.getPayment(payment.id);
    const released = authorized
      ? latest?.status === 'CANCELLED'
      : latest?.status === 'REFUNDED' ||
        Number(latest?.processor?.amountRefunded || 0) >= payment.amount;
    if (!released) throw err;
  }
}

// Returns whether the money was given back. A failure is logged with what to do by hand.
async function releaseOrLog(payment, reason) {
  try {
    await release(payment, reason);
    console.error(`released first payment ${payment.id}: ${reason}`);
    return true;
  } catch (err) {
    console.error(
      payment.status === 'AUTHORIZED'
        ? `AUTHORIZED, release by hand ${payment.id}: cancel it in Primer (${reason}).`
        : `CAPTURED, release by hand ${payment.id}: refund it in Primer (${reason}).`,
      err.message,
    );
    return false;
  }
}

// Releases the payment and stops. The shopper is told the payment was released only if it was.
async function releaseAndFail(payment, reason, message) {
  if (await releaseOrLog(payment, reason)) throw new HttpError(409, message);
  throw new HttpError(
    502,
    `Your payment ${payment.id} was taken but could not be released yet. Do not pay again; the merchant will refund it.`,
  );
}
