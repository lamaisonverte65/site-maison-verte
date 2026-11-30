-- V4.17 : corrections fiscales par nuit et rapprochement des montants officiels.
-- Additif, append-only ; aucune modification des réservations, factures ou paiements.
BEGIN;

CREATE TABLE public.tourist_tax_stay_review_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id uuid NOT NULL REFERENCES public.booking_requests(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('save', 'reset')),
  night_details jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(night_details) = 'array'),
  source_confirmed boolean NOT NULL DEFAULT false,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES auth.users(id),
  CONSTRAINT tourist_tax_review_reset_empty CHECK (action <> 'reset' OR night_details = '[]'::jsonb)
);
CREATE INDEX tourist_tax_review_booking_latest_idx ON public.tourist_tax_stay_review_events
  (booking_id, created_at DESC, id DESC);

CREATE TABLE public.tourist_tax_official_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exercise_year integer NOT NULL CHECK (exercise_year BETWEEN 2026 AND 2100),
  exercise_month integer NOT NULL CHECK (exercise_month BETWEEN 1 AND 12),
  action text NOT NULL CHECK (action IN ('save', 'reset')),
  official_amount_cents integer CHECK (official_amount_cents BETWEEN 0 AND 999999999),
  declared_date date,
  reference text CHECK (reference IS NULL OR length(reference) <= 200),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 5 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid NOT NULL REFERENCES auth.users(id),
  CONSTRAINT tourist_tax_official_event_valid CHECK (
    (action = 'save' AND official_amount_cents IS NOT NULL)
    OR (action = 'reset' AND official_amount_cents IS NULL AND declared_date IS NULL AND reference IS NULL)
  )
);
CREATE INDEX tourist_tax_official_month_latest_idx ON public.tourist_tax_official_events
  (exercise_year, exercise_month, created_at DESC, id DESC);

ALTER TABLE public.tourist_tax_stay_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tourist_tax_official_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tourist_tax_stay_review_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.tourist_tax_official_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.tourist_tax_stay_review_events TO service_role;
GRANT SELECT, INSERT ON TABLE public.tourist_tax_official_events TO service_role;

COMMENT ON TABLE public.tourist_tax_stay_review_events IS
  'Historique immuable des corrections de nuitées pour calcul fiscal Aure Louron. Ne modifie pas booking_requests.';
COMMENT ON TABLE public.tourist_tax_official_events IS
  'Montants officiellement retenus ou déclarés sur Aure Louron, distincts des prélèvements bancaires et du calcul réglementaire.';
COMMIT;
