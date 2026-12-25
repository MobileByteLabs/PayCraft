-- 256 — what the pay page needs to show a UPI QR at once, without Razorpay's method list.
--
-- A UPI-only checkout used to open Razorpay Checkout, which lists one row ("UPI") the buyer must press before
-- any QR appears. The pay page now asks Razorpay for the UPI payment itself and draws the QR straight away;
-- that request needs the amount to authorise and the buyer's phone number, so checkout-initiate stores both.
-- Both are nullable: without them the page opens Razorpay Checkout as before.

ALTER TABLE public.razorpay_checkout_returns
  ADD COLUMN IF NOT EXISTS amount  INT  NULL CHECK (amount IS NULL OR amount > 0),
  ADD COLUMN IF NOT EXISTS contact TEXT NULL CHECK (contact IS NULL OR contact ~ '^\+[1-9][0-9]{7,14}$');

COMMENT ON COLUMN public.razorpay_checkout_returns.amount IS
  'Minor units the first payment authorises (an order: its amount; a subscription: the plan amount, or Razorpay''s Rs 5 authorisation when it starts later).';
COMMENT ON COLUMN public.razorpay_checkout_returns.contact IS 'The buyer''s phone in E.164, when the checkout page collected it.';
