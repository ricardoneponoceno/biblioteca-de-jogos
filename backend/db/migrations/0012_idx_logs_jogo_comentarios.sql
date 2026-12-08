-- 0012 — Índice parcial para consulta de comentários compartilhados por jogo (Issue #40).
-- A constraint UNIQUE (usuario_id, jogo_id) não acelera filtros por jogo_id isolado;
-- este índice parcial cobre contagem e listagem ordenada de reviews preenchidas por jogo.

CREATE INDEX IF NOT EXISTS idx_logs_jogo_comentarios_por_jogo
  ON logs_jogo (jogo_id, updated_at DESC, id DESC)
  WHERE comentarios IS NOT NULL AND btrim(comentarios) <> '';
