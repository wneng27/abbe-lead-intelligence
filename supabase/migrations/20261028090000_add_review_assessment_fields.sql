
-- Add fields for the complete Account Manager review assessment.
-- Existing review records will remain intact.

ALTER TABLE public.reviews
  ADD COLUMN IF NOT EXISTS fit_assessment text,
  ADD COLUMN IF NOT EXISTS person_assessment text,
  ADD COLUMN IF NOT EXISTS timing_assessment text,
  ADD COLUMN IF NOT EXISTS findings text,
  ADD COLUMN IF NOT EXISTS review_notes text,
  ADD COLUMN IF NOT EXISTS missing_information text,
  ADD COLUMN IF NOT EXISTS evidence_reviewed boolean NOT NULL DEFAULT false;
