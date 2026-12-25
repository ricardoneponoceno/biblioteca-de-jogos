-- 0018 — suporte ao importador da Epic Games e padronização canônica de 'EPIC' (Issue #4):
-- 1. Consolida eventual plataforma 'Epic' -> 'EPIC' em plataformas (preservando
--    posses, logs_jogo, contas_plataforma e importacoes_pendentes sem conflito)
--    e em jogos.plataforma, garantindo 'EPIC' presente em qualquer ambiente.
-- 2. Amplia identificador_externo para VARCHAR(128) nas 3 tabelas do importador.
-- 3. Adiciona contas_plataforma.nome_exibicao (ex.: displayName da conta Epic,
--    sem guardar tokens/credenciais) e importacoes_pendentes.data_aquisicao
--    (preservando acquisitionDate da Epic até a resolução manual do pendente).

DO $$
DECLARE
  v_mixed_id INTEGER;
  v_upper_id INTEGER;
BEGIN
  SELECT id INTO v_mixed_id FROM plataformas WHERE nome = 'Epic';
  SELECT id INTO v_upper_id FROM plataformas WHERE nome = 'EPIC';

  IF v_mixed_id IS NOT NULL AND v_upper_id IS NOT NULL THEN
    UPDATE posses p
       SET plataforma_id = v_upper_id
     WHERE p.plataforma_id = v_mixed_id
       AND NOT EXISTS (
         SELECT 1 FROM posses p2
          WHERE p2.usuario_id = p.usuario_id
            AND p2.jogo_id = p.jogo_id
            AND p2.plataforma_id = v_upper_id
       );
    DELETE FROM posses WHERE plataforma_id = v_mixed_id;

    UPDATE logs_jogo
       SET plataforma_id = v_upper_id
     WHERE plataforma_id = v_mixed_id;

    UPDATE contas_plataforma c
       SET plataforma_id = v_upper_id
     WHERE c.plataforma_id = v_mixed_id
       AND NOT EXISTS (
         SELECT 1 FROM contas_plataforma c2
          WHERE c2.usuario_id = c.usuario_id
            AND c2.plataforma_id = v_upper_id
       );
    DELETE FROM contas_plataforma WHERE plataforma_id = v_mixed_id;

    UPDATE importacoes_pendentes ip
       SET plataforma_id = v_upper_id
     WHERE ip.plataforma_id = v_mixed_id
       AND NOT EXISTS (
         SELECT 1 FROM importacoes_pendentes ip2
          WHERE ip2.usuario_id = ip.usuario_id
            AND ip2.plataforma_id = v_upper_id
            AND ip2.titulo = ip.titulo
       );
    DELETE FROM importacoes_pendentes WHERE plataforma_id = v_mixed_id;

    DELETE FROM plataformas WHERE id = v_mixed_id;
  ELSIF v_mixed_id IS NOT NULL AND v_upper_id IS NULL THEN
    UPDATE plataformas SET nome = 'EPIC' WHERE id = v_mixed_id;
  ELSIF v_mixed_id IS NULL AND v_upper_id IS NULL THEN
    INSERT INTO plataformas (nome) VALUES ('EPIC') ON CONFLICT (nome) DO NOTHING;
  END IF;
END $$;

UPDATE jogos
   SET plataforma = 'EPIC'
 WHERE lower(btrim(plataforma)) = 'epic'
   AND plataforma <> 'EPIC';

ALTER TABLE contas_plataforma
  ALTER COLUMN identificador_externo TYPE VARCHAR(128);

ALTER TABLE importacoes_pendentes
  ALTER COLUMN identificador_externo TYPE VARCHAR(128);

ALTER TABLE posses
  ALTER COLUMN identificador_externo TYPE VARCHAR(128);

ALTER TABLE contas_plataforma
  ADD COLUMN IF NOT EXISTS nome_exibicao VARCHAR(120);

ALTER TABLE importacoes_pendentes
  ADD COLUMN IF NOT EXISTS data_aquisicao DATE;
