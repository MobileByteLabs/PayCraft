-- 252_razorpay_checkout_return_orders.sql
--
-- One-time products on Razorpay (a lifetime unlock, a timed pass, a coin pack — and all of them over UPI).
-- checkout-initiate now creates a Razorpay ORDER for them and sends the buyer to the same pay page a
-- subscription uses, so the row's id may be an order id, and it carries the notes the pay page hands
-- Razorpay Checkout (razorpay-webhook grants from them on payment.captured).
--
-- Idempotent.

ALTER TABLE public.razorpay_checkout_returns
  DROP CONSTRAINT IF EXISTS razorpay_checkout_returns_subscription_id_check;
ALTER TABLE public.razorpay_checkout_returns
  ADD CONSTRAINT razorpay_checkout_returns_subscription_id_check
  CHECK (subscription_id ~ '^(sub|order)_[A-Za-z0-9]{6,40}$');

ALTER TABLE public.razorpay_checkout_returns
  ADD COLUMN IF NOT EXISTS notes JSONB NULL;

COMMENT ON COLUMN public.razorpay_checkout_returns.subscription_id IS
  'Razorpay subscription id (sub_…) or, for a one-time product, order id (order_…).';
COMMENT ON COLUMN public.razorpay_checkout_returns.notes IS
  'For an order: the paycraft_* notes passed to Razorpay Checkout so the captured payment carries them.';
