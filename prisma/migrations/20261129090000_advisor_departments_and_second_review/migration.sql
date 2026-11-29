-- The external advisor gets a second review stage, after the Dean / Principal's final decision.
-- Additive: adds one enum value; no existing row is changed.
ALTER TYPE "ReviewStage" ADD VALUE IF NOT EXISTS 'ADVISORY_2';
