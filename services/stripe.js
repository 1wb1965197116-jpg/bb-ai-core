const Stripe = require("stripe");
const User = require("../models/User");

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY)
  : null;

const createCheckout = async (email) => {
  if (!stripe) throw new Error("STRIPE_SECRET_KEY is not configured");
  if (!process.env.BASE_URL) throw new Error("BASE_URL is not configured");
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("A valid account email is required");
  }

  return stripe.checkout.sessions.create({
    mode: "subscription",
    customer_email: email,
    client_reference_id: email,
    metadata: { account_email: email },
    line_items: [{
      price_data: {
        currency: "usd",
        product_data: { name: "BB AI Pro" },
        unit_amount: 999,
        recurring: { interval: "month" }
      },
      quantity: 1
    }],
    success_url: `${process.env.BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${process.env.BASE_URL}/cancel`
  });
};

const verifyStripeEvent = (rawBody, signature) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
    throw new Error("Stripe webhook secrets are not configured");
  }
  return stripe.webhooks.constructEvent(rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET);
};

const handleStripeEvent = async (event) => {
  if (event.type === "checkout.session.completed") {
    const session = event.data.object;
    if (session.payment_status !== "paid") return;
    const email = session.client_reference_id || session.metadata?.account_email ||
      session.customer_details?.email || session.customer_email;
    if (email) await User.findOneAndUpdate({ email }, { pro: true });
  }
};

module.exports = { createCheckout, verifyStripeEvent, handleStripeEvent };
