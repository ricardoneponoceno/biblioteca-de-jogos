-- 0017 — adiciona lojas digitais de PC "Battle.net" e "Microsoft Store" às plataformas.
-- Idempotente (ON CONFLICT (nome) DO NOTHING).

INSERT INTO plataformas (nome) VALUES
  ('Battle.net'),
  ('Microsoft Store')
ON CONFLICT (nome) DO NOTHING;
