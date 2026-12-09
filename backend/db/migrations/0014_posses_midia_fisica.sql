-- 0014 — Identificação de mídia física nas posses (Issue #44).
-- Default FALSE (mídia digital): preserva todas as posses existentes e
-- importações automáticas (ex: Steam) sem impacto retroativo.

ALTER TABLE posses
  ADD COLUMN IF NOT EXISTS midia_fisica BOOLEAN NOT NULL DEFAULT FALSE;
