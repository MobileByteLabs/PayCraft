-- 258 — the method the buyer already chose, for every Razorpay method (not only UPI).
--
-- The hosted checkout asked "how would you like to pay?", and Razorpay Checkout then asked again with its own
-- full list. The buyer's choice — card, netbanking or wallet as well as UPI — is now stored with the checkout,
-- and the pay step opens Razorpay already on that method.

ALTER TABLE public.razorpay_checkout_returns DROP CONSTRAINT IF EXISTS razorpay_checkout_returns_method_check;
ALTER TABLE public.razorpay_checkout_returns
  ADD CONSTRAINT razorpay_checkout_returns_method_check
  CHECK (method IS NULL OR method IN ('upi', 'card', 'netbanking', 'wallet'));
