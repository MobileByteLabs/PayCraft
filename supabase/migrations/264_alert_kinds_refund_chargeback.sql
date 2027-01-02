-- 264: let refund and chargeback alerts be stored.
--
-- `_shared/refund.ts` builds alerts of kind 'refund' and 'chargeback' for every provider's refund and dispute
-- webhook, but tenant_alerts_shape never listed those kinds, so tenant_alert_record raised a check violation
-- and the webhook (which alerts best-effort) swallowed it: no owner was ever told about a refund or a dispute.
-- Found by the PayCraft sandbox firing a dispute. 243's CHECK shape + the two kinds, and 'high_value_abandon',
-- the third kind AlertKind (alert-channels.ts) names that the CHECK did not.
ALTER TABLE public.tenant_alerts DROP CONSTRAINT IF EXISTS tenant_alerts_shape;
ALTER TABLE public.tenant_alerts ADD CONSTRAINT tenant_alerts_shape CHECK (
      kind IN ('paid_not_granted', 'webhook_sig_fail', 'webhook_proc_fail', 'failure_rate_spike',
               'abandon_digest', 'decline_digest', 'limit_warn', 'limit_hit', 'webhook_fail', 'sub_expiry',
               'ai_insight', 'channel_test', 'release_regression', 'sign_in_failing', 'paywall_silent',
               'billing_issue', 'channel_health', 'refund', 'chargeback', 'high_value_abandon')
  AND severity IN ('critical', 'digest')
  AND length(dedupe_key) BETWEEN 1 AND 200
  AND length(title) BETWEEN 1 AND 200
  AND length(body) <= 4000
);
