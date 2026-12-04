# Stripe Billing with Primer: Stripe owns the subscription, Primer processes the payments

Stripe Billing keeps the plan, subscription and invoices. Primer Checkout authorizes and vaults the first payment, and your server charges each renewal through Primer when Stripe asks. Nothing is created in Stripe until the first payment is authorized. All state lives in Stripe and in the Primer payment. For concepts and Dashboard setup, see the [Stripe Billing guide](https://primer.io/docs/subscriptions/stripe-billing). Sandbox only: `server/config.js` refuses Stripe keys that don't start with `sk_test_` or `rk_test_`.

## How it works

First payment:

1. Subscribe: `POST /api/subscribe` (`server/app.js`) previews the first invoice in Stripe (`server/stripe.js`) and returns the amount with a new order id.
2. Client session: `POST /api/client-session` (`server/primer.js`) previews again, so the amount is Stripe's. It uses the server-generated `orderId` and `customerId`, `vaultOnSuccess` and `FIRST_PAYMENT` with `firstPaymentReason: 'Recurring'`, and puts the price id and email in the session metadata.
3. Checkout: `public/app.js` mounts `<primer-checkout>` and, on `primer:payment-success`, posts the order id and payment id to `POST /api/payment-complete`.
4. Payment-complete (`server/first-payment.js`): read the Primer payment and its metadata, find the `MULTI_USE` vaulted token, then create the Stripe customer, the custom payment method and the subscription. Check that the invoice's `amount_due` equals the authorized amount, capture the payment in Primer, report it to Stripe and attach it to the invoice, which activates the subscription.

A declined payment leaves nothing in Stripe. The payment is canceled (or refunded, if already captured) and nothing is subscribed when:

- the price changed between the preview and the subscription, in which case the subscription is canceled too;
- `STRIPE_PRICE_ID` changed after the checkout started;
- the card was not vaulted, or the Stripe calls failed before the subscription existed;
- the order already has another payment that wins. One order gets one customer and one subscription. An approved payment beats a pending one (an abandoned 3DS challenge stays pending), and the earliest wins within each group. A payment that authorizes after the subscription exists for another payment is released, and so is one that arrives after the order's sign-up was canceled (the shopper is told to start again);
- the API key can't list payments (`transactions:read` missing). `/api/client-session` then returns 503, and a payment that still arrives is released.

Renewals:

1. Stripe webhook: `invoice.payment_attempt_required` reaches `server/webhooks.js`.
2. Primer MIT payment: `server/renewal.js` charges the stored token with `paymentType: 'SUBSCRIPTION'`, under the customer id in the Stripe customer's `primer_customer_id` metadata, falling back to the Stripe customer id when that metadata is missing.
3. Classify: `classifyPayment` (`server/primer.js`) returns approved, pending, hard, soft or unknown. Unknown reports nothing.
4. Stamp: a decline goes into invoice metadata for Stripe's automations.
5. Report: `reportRenewalAttempt` (`server/stripe.js`) records the attempt on the invoice's payment record.

The Primer `PAYMENT.STATUS` webhook (`server/primer-events.js`) settles PENDING renewals and also completes the first payment in case `POST /api/payment-complete` never arrives, or arrives while the payment is still PENDING.

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Your server
    participant P as Primer
    participant T as Stripe Billing
    B->>S: POST /api/subscribe
    S->>T: Preview first invoice (nothing created)
    T-->>S: amount_due
    B->>S: POST /api/client-session
    S->>P: POST /client-session (orderId, customerId, vaultOnSuccess)
    P-->>S: clientToken
    S-->>B: clientToken
    Note over B: Shopper pays in Primer Checkout, payment authorized
    B->>S: POST /api/payment-complete (orderId, primerPaymentId)
    S->>P: GET /payments, GET /payment-instruments
    S->>T: Customer, custom payment method, subscription
    T-->>S: Open invoice
    S->>P: Capture payment
    S->>T: Payment record, attach to invoice
    Note over T: Subscription active
    T->>S: invoice.payment_attempt_required
    S->>T: Read invoice and payment method
    S->>P: POST /payments (token, SUBSCRIPTION)
    P-->>S: Status and decline detail
    S->>T: Stamp decline, report attempt
```

## Prerequisites

See the [guide's prerequisites](https://primer.io/docs/subscriptions/stripe-billing#prerequisites). This example needs:

- A Primer API key with these [scopes](https://primer.io/docs/api-reference/get-started/authentication): `client_tokens:write` (client sessions), `transactions:authorize` (payments), `transactions:read` (reading payments and listing an order's payments), `transactions:capture`, `transactions:cancel`, `transactions:refund` and `payment_instrument:read` (the vaulted token).
- A Primer Workflow with a processor. The sign-up payment should authorize without capturing, as the guide says. The example also works if the Workflow captures: it skips its own capture when the payment is already `SETTLING` or `SETTLED`.
- Stripe third-party payment processing, enabled by your Stripe account team.
- A Stripe custom payment method type, with its id in `STRIPE_CPM_TYPE_ID`.
- A Stripe webhook for `invoice.payment_attempt_required`.
- A Primer webhook for `PAYMENT.STATUS`. PENDING payments normally settle through this webhook.
- A retry schedule, and a Stripe Billing automation that reads the invoice metadata `primer_decline_classification` for hard declines.
- Node 22 or later.

## Run it

```bash
cp .env.example .env   # fill in the values
npm install
stripe listen --print-secret   # copy the whsec_... value into STRIPE_WEBHOOK_SECRET in .env
npm start
```

The server listens on `http://127.0.0.1:3000` by default (`HOST`, `PORT`). In a second terminal, forward Stripe events to it:

```bash
stripe listen --events invoice.payment_attempt_required --forward-to 127.0.0.1:3000/api/webhooks/stripe
```

Open the page and pay with a test card for the processor in your Primer Workflow. For the Primer Sandbox Processor, see [its test cards](https://primer.io/docs/testing/primer-sandbox-processor).

The server reads `.env` only at startup, so restart it after any change.

A first card test needs no public tunnel for the Primer webhook, but `PRIMER_WEBHOOK_SECRET` must still be set because the server checks for it at startup. A placeholder works when you skip the tunnel. You need the tunnel for PENDING payments and for the webhook's backup completion of a first payment: tunnel to the server's port and register `<tunnel URL>/api/webhooks/primer` in Primer. Then replace the placeholder in `PRIMER_WEBHOOK_SECRET` with the real secret, which the server uses to verify each webhook's signature, and restart the server. The tunnel exposes every route, so keep it to sandbox.

For renewals, set `STRIPE_USE_TEST_CLOCK=1`, restart the server, then subscribe and complete a first payment. A subscription created before the restart has no clock, and `advance-clock` says so. Run `npm run advance-clock -- <subscriptionId>`. It advances the clock once. Wait for `renewal reported` in the server log before running it again: in our testing, Stripe returned `429` for writes while a test clock advanced (observed, not documented), and the server retries once when that happens.

## What a successful run looks like

![The example page after a first payment. Under "First invoice: £19.00" it shows "Payment received. The server is confirming it with Stripe; see What happened below." The What happened list reads: first invoice previewed, checkout session created, mounting checkout, checkout ready, Primer payment succeeded, and "Reported to Stripe: subscription sub_… is active".](docs/successful-run.png)

After a first payment, the "What happened" list on the page reads:

```text
First invoice previewed: <amount>. Nothing is created in Stripe yet.
Checkout session created
Mounting checkout
Checkout ready
Primer payment <payment id> succeeded
Reported to Stripe: subscription sub_… is active
```

The server log shows `invoice previewed order_… <amount in minor units> <currency>` at the first step and `first payment reported order_… subscription sub_… active` at the end.

`npm run advance-clock -- sub_…` prints:

```text
Advancing <clock id> to <renewal time>
Clock is ready. In the server log, look for:
  renewal requested ...   Stripe asked for payment
  renewal outcome ...     Primer answered, with its classification
  renewal reported ...    Stripe has the outcome; safe to advance again
Then check the subscription and invoice in the Stripe Dashboard.
```

The server log then shows these three lines, and the outcome ends in `approved`:

```text
renewal requested in_… <amount in minor units> <currency>
renewal outcome <payment id> <status> approved
renewal reported in_… Primer payment <payment id> paid
```

A line starting with `STRANDED`, `OUTCOME UNKNOWN` or `renewal failed` means something needs attention. [Things to know](#things-to-know) explains `STRANDED` and `OUTCOME UNKNOWN`. A `renewal failed` line names the Stripe event, the invoice and the error.

## Things to know

- Stripe expires an incomplete subscription 23 hours after creation, so the server reports the first payment in the same request that creates the subscription (`server/first-payment.js`).
- Amounts come from the Stripe preview, never the browser. The price comes from `STRIPE_PRICE_ID`.
- The client session metadata (`signupFlow`, `stripePriceId`, `email`) is how the sign-up finishes: the server reads it back from the Primer payment, so the example needs no database.
- Webhooks get a 200 before any work (`server/webhooks.js`). On Vercel or Lambda, run that work through `after()`/`waitUntil` or a queue (AGENTS.md rule 17).
- The sign-up's Stripe writes use idempotency keys `clock`, `customer`, `cpm`, `attach-pm`, `subscription`, `report` and `attach`, each with the Primer payment id. Renewal reports use `attempt` the same way, and `reported` is keyed on invoice and attempt (`server/stripe.js`). Timestamps, including the test clock's start, come from the Primer payment date, so a repeat sends identical parameters. Stripe may remove a key after 24 hours.
- The browser route and the Primer webhook can both complete the first payment, and together they create one customer and one subscription. Primer sends a webhook for every status change, so a repeat can arrive after Stripe has removed the keys. Each run therefore lists the order's Primer payments, searches Stripe for the customer whose `primer_order_id` metadata is the order, and reuses that customer's subscription, or the customer itself if an earlier run stopped before creating one. The customer's metadata keeps `primer_payment_id` and `primer_first_invoice_id`. [Stripe search](https://docs.stripe.com/search) is not meant for read-after-write: new data is usually searchable within a minute. Until then, only the idempotency keys keep a repeat from creating a second customer.
- The Primer capture, cancel and refund calls have keys `capture:<payment id>`, `cancel:<payment id>` and `refund:<payment id>`. The Primer renewal payment has its own `X-Idempotency-Key`, `renewal:<invoice>:<attempts>` (`server/renewal.js`).
- PENDING is never reported.
- A decline is stamped on the invoice before it is reported.
- If Primer took the money but the sign-up could not finish, the shopper sees "Do not pay again" and the server logs a line starting with `STRANDED`. For a first payment, the line says one of two things. `Stripe has no subscription` (or `approved more than 23 hours ago and has no subscription`): cancel or refund the payment in Primer, or create the subscription by hand. `subscription sub_… exists`: capture the payment if it is still AUTHORIZED and report it to Stripe by hand before the deadline in the line (23 hours after the subscription was created), or refund it in Primer and cancel the subscription. A failed release logs `AUTHORIZED, release by hand <payment id>` or `CAPTURED, release by hand <payment id>`: cancel or refund it in Primer. A renewal's `STRANDED renewal` line names the invoice and the markers to clear. Nothing retries any of these.
- An unknown Primer outcome is never reported to Stripe. If a renewal's payment request times out, errors or returns a 5xx, the server logs `OUTCOME UNKNOWN: check Primer payments with orderId=<invoice id>`. An unrecognized status logs `renewal outcome unknown: check Primer payment <payment id> for invoice <invoice id>`. For a first payment, the shopper is told to check the Primer dashboard.
- The example is card-only. Enable only cards for this checkout in the Primer Dashboard. The page sets no `redirect.returnUrl`, so Primer Checkout fails to start if a redirect method is enabled, and a redirect would return to a page that no longer holds the order id.
- The server listens on 127.0.0.1 and the API routes have no auth. Add your own before exposing them.
- The Stripe API version is pinned to `2026-10-28.endive` (`server/stripe.js`).

## Where this differs from the guide

- The renewal idempotency key uses its own attempt counter, because Stripe's [`attempt_count`](https://docs.stripe.com/api/invoices/object#invoice_object-attempt_count) doesn't rise on manual retries.
- The renewal sends `customerId`, which Primer requires with a vaulted token, plus `authorizationType: 'FINAL'` and metadata linking it to the Stripe invoice. The guide's renewal sample omits `customerId`.
- The guide stores the order's parameters against your own order reference. This example stores them in the Primer client session metadata.
- The guide's sample always sends the capture and cancels the Primer payment on an amount mismatch. This example captures only while the payment is `AUTHORIZED`, and refunds instead of canceling when the payment was already captured.
- The guide's sign-up sample has no repeat protection. This example looks up an existing customer and subscription for the order and cancels or refunds any later payment for the same order, because its webhook can run the completion again.

## Docs

- [Stripe Billing guide](https://primer.io/docs/subscriptions/stripe-billing)
- [Install Primer Checkout](https://primer.io/docs/checkout/primer-checkout/installation)
- [Checkout events reference](https://primer.io/docs/sdk/primer-checkout-web/events-reference)
- [Configure Primer webhooks](https://primer.io/docs/api-reference/get-started/configure-webhooks)
- [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)
- [Stripe test clocks](https://docs.stripe.com/billing/testing/test-clocks/api-advanced-usage)
