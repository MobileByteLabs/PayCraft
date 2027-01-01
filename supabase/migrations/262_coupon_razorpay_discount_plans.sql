-- Migration 262 — a "forever" code on a Razorpay plan with no Razorpay offer.
--
-- Razorpay discounts a subscription only through an Offer made in its dashboard. Without one, a code that
-- lasts for the life of the subscription is honoured by subscribing the buyer to a DISCOUNTED COPY of the
-- plan (same period, reduced amount), created at Razorpay on first use. This remembers those copies so each
-- is created once: { "<mode>:<full plan id>:<percent>": "<discounted plan id>" }.

ALTER TABLE public.tenant_coupons
  ADD COLUMN IF NOT EXISTS razorpay_discount_plan_ids JSONB NOT NULL DEFAULT '{}'::jsonb;
