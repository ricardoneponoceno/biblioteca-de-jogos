-- 0015 — adiciona plataforma genérica "PC" para jogos sem loja específica
-- (mídia física de PC, standalone, Torrent ou origem não lembrada).
-- Idempotente (ON CONFLICT (nome) DO NOTHING).

INSERT INTO plataformas (nome) VALUES
  ('PC')
ON CONFLICT (nome) DO NOTHING;
