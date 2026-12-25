-- 257 — the app's own website, for the way back after a hosted checkout.
--
-- The hosted checkout's result page could only offer a link back to whatever `return_url` the checkout link
-- carried, and never go there by itself: a link is easy to craft, so an unregistered address must stay a
-- choice the buyer makes. With the app's site on file the page can return the buyer automatically — to
-- `return_url` when it is on this site, or to the site itself when no address was given.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS site_url TEXT NULL CHECK (site_url IS NULL OR site_url ~ '^https://[A-Za-z0-9.-]+(/.*)?$');

COMMENT ON COLUMN public.tenants.site_url IS
  'The app''s own website (https). Buyers are returned here after a hosted checkout; a return_url on this site is followed automatically.';
