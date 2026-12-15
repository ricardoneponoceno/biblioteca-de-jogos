-- 0016 — padroniza plataformas legadas e nomes de consoles Nintendo:
-- 1. Unifica variantes legadas de Epic na coluna jogos.plataforma
--    ('EPIC Ricardo', 'EPIC Larissa', 'EPIC RIcardo') em 'EPIC'.
-- 2. Consolida 'Nintendo 3ds' -> 'Nintendo 3DS' preservando o id e vínculos
--    existentes (posses/logs/contas/pendentes) e removendo o registro duplicado.
-- 3. Renomeia 'Wii' -> 'Nintendo Wii' e 'Wii U' -> 'Nintendo Wii U' em
--    plataformas e jogos.plataforma.
-- Idempotente tanto em produção quanto em bancos novos/testes.

UPDATE jogos
   SET plataforma = 'EPIC'
 WHERE lower(btrim(plataforma)) IN ('epic ricardo', 'epic larissa');

DO $$
DECLARE
  v_lower_id INTEGER;
  v_upper_id INTEGER;
BEGIN
  SELECT id INTO v_lower_id FROM plataformas WHERE nome = 'Nintendo 3ds';
  SELECT id INTO v_upper_id FROM plataformas WHERE nome = 'Nintendo 3DS';

  IF v_lower_id IS NOT NULL AND v_upper_id IS NOT NULL THEN
    UPDATE posses p
       SET plataforma_id = v_lower_id
     WHERE p.plataforma_id = v_upper_id
       AND NOT EXISTS (
         SELECT 1 FROM posses p2
          WHERE p2.usuario_id = p.usuario_id
            AND p2.jogo_id = p.jogo_id
            AND p2.plataforma_id = v_lower_id
       );
    DELETE FROM posses WHERE plataforma_id = v_upper_id;

    UPDATE logs_jogo
       SET plataforma_id = v_lower_id
     WHERE plataforma_id = v_upper_id;

    UPDATE contas_plataforma c
       SET plataforma_id = v_lower_id
     WHERE c.plataforma_id = v_upper_id
       AND NOT EXISTS (
         SELECT 1 FROM contas_plataforma c2
          WHERE c2.usuario_id = c.usuario_id
            AND c2.plataforma_id = v_lower_id
       );
    DELETE FROM contas_plataforma WHERE plataforma_id = v_upper_id;

    UPDATE importacoes_pendentes ip
       SET plataforma_id = v_lower_id
     WHERE ip.plataforma_id = v_upper_id
       AND NOT EXISTS (
         SELECT 1 FROM importacoes_pendentes ip2
          WHERE ip2.usuario_id = ip.usuario_id
            AND ip2.plataforma_id = v_lower_id
            AND ip2.titulo = ip.titulo
       );
    DELETE FROM importacoes_pendentes WHERE plataforma_id = v_upper_id;

    DELETE FROM plataformas WHERE id = v_upper_id;
    UPDATE plataformas SET nome = 'Nintendo 3DS' WHERE id = v_lower_id;
  ELSIF v_lower_id IS NOT NULL AND v_upper_id IS NULL THEN
    UPDATE plataformas SET nome = 'Nintendo 3DS' WHERE id = v_lower_id;
  END IF;
END $$;

UPDATE jogos
   SET plataforma = 'Nintendo 3DS'
 WHERE plataforma = 'Nintendo 3ds';

UPDATE plataformas
   SET nome = 'Nintendo Wii'
 WHERE nome = 'Wii'
   AND NOT EXISTS (SELECT 1 FROM plataformas WHERE nome = 'Nintendo Wii');

UPDATE plataformas
   SET nome = 'Nintendo Wii U'
 WHERE nome = 'Wii U'
   AND NOT EXISTS (SELECT 1 FROM plataformas WHERE nome = 'Nintendo Wii U');

UPDATE jogos
   SET plataforma = 'Nintendo Wii'
 WHERE plataforma = 'Wii';

UPDATE jogos
   SET plataforma = 'Nintendo Wii U'
 WHERE plataforma = 'Wii U';
