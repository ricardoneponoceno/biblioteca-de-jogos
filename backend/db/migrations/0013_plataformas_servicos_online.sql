-- 0013 — serviços online de assinatura/catálogo como plataformas (Issue #41).
-- Idempotente (ON CONFLICT (nome) DO NOTHING).

INSERT INTO plataformas (nome) VALUES
  ('Nintendo Switch Online'),
  ('PlayStation Plus'),
  ('Xbox Game Pass')
ON CONFLICT (nome) DO NOTHING;
