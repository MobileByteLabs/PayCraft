-- 251_razorpay_checkout_return_method.sql
--
-- UPI as its own way to pay (processed by Razorpay). checkout-initiate stores which method the buyer chose
-- next to the return URLs, and PayCraft's pay page (/pay/razorpay/{subscription_id}) opens Razorpay Checkout
-- showing only that method. NULL = every method Razorpay offers, exactly as before.
--
-- Idempotent.

ALTER TABLE public.razorpay_checkout_returns
  ADD COLUMN IF NOT EXISTS method TEXT NULL
  CONSTRAINT razorpay_checkout_returns_method_check CHECK (method IS NULL OR method IN ('upi'));

COMMENT ON COLUMN public.razorpay_checkout_returns.method IS
  'Payment method the pay page is restricted to (upi), or NULL for all of Razorpay''s methods.';
