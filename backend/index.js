// Importa as bibliotecas
require('dotenv').config({ path: './.env' });
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('./db');
const { resolverCapasSteamEmLote, steamLibraryCoverFallbackUrl } = require('./steam-covers');
const {
  resolverSteamId64,
  construirIndiceCatalogoSteam,
  classificarJogosSteam,
} = require('./steam-import');
const {
  EPIC_AUTH_REDIRECT_URL,
  extrairAuthorizationCodeEpic,
  autenticarCodigoEpic,
  encerrarSessaoEpic,
  consultarBibliotecaEpic,
  construirIndiceCatalogoEpic,
  classificarJogosEpic,
  ehUrlCapaVerticalEpicConfirmada,
  deveSubstituirCapaPorVerticalEpic,
} = require('./epic-import');
const { buscarTitulosNoCatalogo } = require('./busca-titulo');

const JWT_SECRET = process.env.JWT_SECRET;
// Falha cedo, no boot, em vez de subir "saudável" e só quebrar na primeira
// requisição de auth — sem o segredo, assinar/verificar token é impossível.
if (!JWT_SECRET) {
  throw new Error('JWT_SECRET não definido — configure a variável de ambiente antes de iniciar o servidor.');
}
const JWT_EXPIRES_IN = '30d';
// Hash "de mentira" pra comparar quando o username não existe — sem isso, bcrypt.compare()
// só roda quando o usuário é encontrado, e login com username inexistente responde muito
// mais rápido que senha errada (mesma mensagem de erro, tempo de resposta diferente:
// um atacante consegue enumerar usernames cadastrados só medindo o tempo).
const DUMMY_HASH = bcrypt.hashSync('senha-de-mentira-so-pra-gastar-tempo-de-cpu', 10);

const app = express();
const port = process.env.PORT || 3000;

// --- Configuração de CORS Dinâmica ---
const allowedOrigins = process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',') : [];

const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      callback(new Error('Não permitido pela política de CORS'));
    }
  },
  // Sem isso, o navegador não deixa o JS ler o header X-New-Token da resposta —
  // CORS só expõe um conjunto pequeno de headers "seguros" por padrão.
  exposedHeaders: ['X-New-Token'],
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '512kb' }));

// --- ROTAS ---

app.get('/', (req, res) => {
  res.send('API da Biblioteca de Jogos está funcionando!');
});

app.get('/config', (req, res) => {
  res.json({
    hltbApiUrl: process.env.HLTB_API_URL,
    rawgApiUrl: process.env.RAWG_API_URL,
    steamImportEnabled: Boolean(process.env.STEAM_API_KEY),
    epicImportEnabled: process.env.EPIC_IMPORT_ENABLED !== 'false',
    epicAuthUrl: EPIC_AUTH_REDIRECT_URL,
  });
});

function assinarToken(usuario) {
  return jwt.sign({ usuario_id: usuario.id, is_admin: usuario.is_admin }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN, algorithm: 'HS256' });
}

const QUINZE_DIAS_EM_SEGUNDOS = 15 * 24 * 60 * 60;

// Exige um JWT válido no header Authorization: Bearer <token>. Renovação deslizante:
// se faltar menos de 15 dias pra expirar, devolve um token novo no header X-New-Token
// (o frontend precisa checar esse header em toda resposta e substituir o token guardado).
function autenticar(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Não autenticado.' });
  }
  const token = authHeader.slice('Bearer '.length);
  try {
    // algorithms explícito: não deixa o verify aceitar nada além de HS256
    // (defesa contra algorithm confusion caso um dia se use chave assimétrica).
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    // is_admin do token é só dica de UI (o frontend decodifica pra mostrar/esconder
    // botões); a autorização de verdade é o apenasAdmin, que relê is_admin do banco.
    req.usuario = { id: payload.usuario_id, is_admin: payload.is_admin };

    const segundosRestantes = payload.exp - Math.floor(Date.now() / 1000);
    if (segundosRestantes < QUINZE_DIAS_EM_SEGUNDOS) {
      res.setHeader('X-New-Token', assinarToken(req.usuario));
    }

    next();
  } catch (err) {
    return res.status(401).json({ error: 'Token inválido ou expirado.' });
  }
}

// Exige que o usuário autenticado (já validado por autenticar()) seja admin. Usado nas
// rotas que editam o catálogo canônico de jogos — não confundir com o uso normal do app
// (gerenciar a própria biblioteca), que não exige is_admin nenhum.
// Relê is_admin do banco em vez de confiar no claim do token: senão uma demoção
// (is_admin -> false no banco) nunca teria efeito, porque o token antigo — e cada
// token renovado a partir dele — continuaria dizendo is_admin: true pra sempre.
async function verificarIsAdmin(usuarioId) {
  const result = await db.query('SELECT is_admin FROM usuarios WHERE id = $1', [usuarioId]);
  const usuario = result.rows[0];
  return !!(usuario && usuario.is_admin);
}

async function apenasAdmin(req, res, next) {
  try {
    const ehAdmin = await verificarIsAdmin(req.usuario.id);
    if (!ehAdmin) {
      return res.status(403).json({ error: 'Apenas administradores podem realizar esta ação.' });
    }
    next();
  } catch (err) {
    console.error('Erro ao verificar permissão de admin:', err);
    res.status(500).json({ error: 'Erro ao verificar permissão.' });
  }
}

app.post('/registro', async (req, res) => {
  const { username, password } = req.body || {};
  // typeof antes de qualquer uso: um array (ex: password: ["a","b","c","d","e","f"])
  // tem .length e passaria na checagem de tamanho, quebrando só lá no bcrypt.
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ error: 'Username e senha são obrigatórios.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'A senha precisa ter pelo menos 6 caracteres.' });
  }
  try {
    const password_hash = await bcrypt.hash(password, 10);
    const result = await db.query(
      'INSERT INTO usuarios(username, password_hash) VALUES ($1, $2) RETURNING id, username, is_admin, avatar_url, bio',
      [username.trim().toLowerCase(), password_hash]
    );
    const usuario = result.rows[0];
    res.status(201).json({ token: assinarToken(usuario), avatar_url: usuario.avatar_url || null, bio: usuario.bio || null });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Esse username já está cadastrado.' });
    }
    console.error('Erro ao registrar usuário:', err);
    res.status(500).json({ error: 'Erro ao registrar usuário.' });
  }
});

app.post('/login', async (req, res) => {
  const { username, password } = req.body || {};
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    return res.status(400).json({ error: 'Username e senha são obrigatórios.' });
  }
  try {
    const result = await db.query('SELECT id, username, password_hash, is_admin, avatar_url, bio FROM usuarios WHERE username = $1', [username.trim().toLowerCase()]);
    const usuario = result.rows[0];
    // Roda bcrypt.compare() sempre, mesmo sem usuário (contra o DUMMY_HASH) — o tempo de
    // resposta fica igual nos dois casos, sem vazar quais usernames estão cadastrados.
    const senhaValida = await bcrypt.compare(password, usuario ? usuario.password_hash : DUMMY_HASH);
    // Mensagem genérica de propósito — não indica se o username existe ou se a senha está errada.
    if (!usuario || !senhaValida) {
      return res.status(401).json({ error: 'Username ou senha inválidos.' });
    }
    res.status(200).json({ token: assinarToken(usuario), avatar_url: usuario.avatar_url || null, bio: usuario.bio || null });
  } catch (err) {
    console.error('Erro ao fazer login:', err);
    res.status(500).json({ error: 'Erro ao fazer login.' });
  }
});

app.get('/generos', async (req, res) => {
  try {
    const result = await db.query('SELECT * FROM generos ORDER BY name ASC');
    res.status(200).json(result.rows);
  } catch (err) {
    console.error("Erro ao procurar géneros:", err);
    res.status(500).send({ error: 'Erro ao procurar os géneros.' });
  }
});

function extrairUsuarioOpcional(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length);
  try {
    const payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    return { id: payload.usuario_id, is_admin: payload.is_admin };
  } catch (err) {
    return null;
  }
}

app.get('/jogos', async (req, res) => {
    const {
      titulo,
      plataforma,
      genero,
      gameplay_min,
      gameplay_max,
      metacritic_min,
      metacritic_max,
      faltando,
      ordem,
      aproximado,
      limit,
      plataforma_id,
      identificador_externo,
    } = req.query;

    const tituloStr = typeof titulo === 'string' ? titulo.trim() : '';
    const permitirAproximado = aproximado === '1' || aproximado === 'true';
    const rawLimit = limit !== undefined ? Number.parseInt(limit, 10) : NaN;
    const limitNum = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : null;

    const usuarioOpcional = extrairUsuarioOpcional(req);
    const platIdNum = plataforma_id !== undefined ? Number.parseInt(plataforma_id, 10) : NaN;
    const idExternoStr = typeof identificador_externo === 'string' ? identificador_externo.trim().slice(0, 64) : '';
    const buscarPorVinculoExterno = Boolean(
      usuarioOpcional && Number.isInteger(platIdNum) && platIdNum > 0 && idExternoStr
    );

    const temFiltrosSqlAdicionais = Boolean(
      plataforma || genero || gameplay_min || gameplay_max || metacritic_min || metacritic_max || faltando
    );

    let query = `
      SELECT 
        j.*, 
        (SELECT array_agg(g.name) FROM generos g JOIN jogo_generos jg ON g.id = jg.genero_id WHERE jg.game_id = j.id) as generos,
        (SELECT count(*)::int FROM logs_jogo lc WHERE lc.jogo_id = j.id AND lc.comentarios IS NOT NULL AND btrim(lc.comentarios) <> '') as total_comentarios,
        (SELECT count(*)::int FROM posses p WHERE p.jogo_id = j.id) as total_posses,
        (SELECT count(*)::int FROM logs_jogo lg WHERE lg.jogo_id = j.id) as total_logs
      FROM jogos j
    `;
    const whereClauses = [];
    const values = [];
    let paramIndex = 1;

    try {
      let buscaResultado = null;
      let totalGames = null;
      let rankPorId = null;
      let vinculoIdsSet = null;

      if (tituloStr || buscarPorVinculoExterno) {
        const promessas = [db.query('SELECT id, titulo, lancamento FROM jogos')];
        if (buscarPorVinculoExterno) {
          promessas.push(
            db.query(
              `SELECT DISTINCT jogo_id FROM posses
               WHERE plataforma_id = $1 AND identificador_externo = $2
               UNION
               SELECT DISTINCT jogo_id FROM importacoes_pendentes
               WHERE plataforma_id = $1 AND identificador_externo = $2 AND jogo_id IS NOT NULL`,
              [platIdNum, idExternoStr]
            )
          );
        }

        const [jogosBaseRes, vinculoRes] = await Promise.all(promessas);
        totalGames = jogosBaseRes.rows.length;
        vinculoIdsSet = new Set(vinculoRes ? vinculoRes.rows.map((r) => r.jogo_id) : []);

        const limitePreSql = temFiltrosSqlAdicionais || ordem === 'recentes' || ordem === 'antigos' ? null : limitNum;
        buscaResultado = buscarTitulosNoCatalogo(jogosBaseRes.rows, tituloStr, {
          permitirAproximado,
          limit: limitePreSql,
          idsVinculoExterno: vinculoIdsSet,
        });

        if (buscaResultado.matches.length === 0) {
          return res.status(200).json({
            filteredGames: [],
            totalGames,
            buscaMeta: {
              fallback_aproximado: false,
              query_normalizada: buscaResultado.query_normalizada,
              tem_vinculo_externo: false,
            },
          });
        }

        const matchedIds = buscaResultado.matches.map((m) => m.id);
        rankPorId = new Map(matchedIds.map((id, idx) => [id, idx]));
        whereClauses.push(`j.id = ANY($${paramIndex++}::int[])`);
        values.push(matchedIds);
      }

      if (plataforma) {
          whereClauses.push(`j.plataforma = $${paramIndex++}`);
          values.push(plataforma);
      }
      if (gameplay_min) {
          whereClauses.push(`j.gameplay_minutos >= $${paramIndex++}`);
          values.push(gameplay_min);
      }
      if (gameplay_max) {
          whereClauses.push(`j.gameplay_minutos <= $${paramIndex++}`);
          values.push(gameplay_max);
      }
      if (metacritic_min) {
          whereClauses.push(`j.metacritic >= $${paramIndex++}`);
          values.push(metacritic_min);
      }
      if (metacritic_max) {
          whereClauses.push(`j.metacritic <= $${paramIndex++}`);
          values.push(metacritic_max);
      }
      if (genero) {
          query += ` JOIN jogo_generos jg_filter ON j.id = jg_filter.game_id JOIN generos g_filter ON jg_filter.genero_id = g_filter.id`;
          whereClauses.push(`g_filter.name = $${paramIndex++}`);
          values.push(genero);
      }
      if (faltando === 'sem_capa') {
          whereClauses.push(`(j.capa IS NULL OR btrim(j.capa) = '')`);
      } else if (faltando === 'sem_generos') {
          whereClauses.push(`NOT EXISTS (SELECT 1 FROM jogo_generos jg_chk WHERE jg_chk.game_id = j.id)`);
      } else if (faltando === 'sem_hltb') {
          whereClauses.push(`(j.gameplay_minutos IS NULL OR j.gameplay_minutos <= 0)`);
      } else if (faltando === 'sem_metacritic') {
          whereClauses.push(`j.metacritic IS NULL`);
      } else if (faltando === 'sem_rawg') {
          whereClauses.push(`j.rawg_id IS NULL`);
      } else if (faltando === 'incompletos') {
          whereClauses.push(`((j.capa IS NULL OR btrim(j.capa) = '') OR NOT EXISTS (SELECT 1 FROM jogo_generos jg_chk WHERE jg_chk.game_id = j.id) OR j.gameplay_minutos IS NULL OR j.gameplay_minutos <= 0 OR j.metacritic IS NULL)`);
      }

      if (whereClauses.length > 0) {
          query += ` WHERE ${whereClauses.join(' AND ')}`;
      }

      let orderBySql = 'j.titulo ASC';
      if (ordem === 'recentes') {
          orderBySql = 'j.id DESC';
      } else if (ordem === 'antigos') {
          orderBySql = 'j.id ASC';
      }

      query += ` GROUP BY j.id ORDER BY ${orderBySql}`;
      if (limitNum && !rankPorId) {
          query += ` LIMIT $${paramIndex++}`;
          values.push(limitNum);
      }

      const [filteredResult, totalResult] = totalGames === null
        ? await Promise.all([db.query(query, values), db.query('SELECT COUNT(*) FROM jogos')])
        : [await db.query(query, values), null];

      let rows = filteredResult.rows;
      if (rankPorId && ordem !== 'recentes' && ordem !== 'antigos') {
        rows = rows.slice().sort((a, b) => (rankPorId.get(a.id) ?? 999999) - (rankPorId.get(b.id) ?? 999999));
      }
      if (limitNum && rows.length > limitNum) {
        rows = rows.slice(0, limitNum);
      }
      if (vinculoIdsSet && vinculoIdsSet.size > 0) {
        rows = rows.map((row) =>
          vinculoIdsSet.has(row.id)
            ? { ...row, vinculo_steam_conhecido: true, vinculo_externo_conhecido: true }
            : row
        );
      }

      const payload = {
        filteredGames: rows,
        totalGames: totalGames !== null ? totalGames : parseInt(totalResult.rows[0].count, 10),
      };
      if (buscaResultado) {
        payload.buscaMeta = {
          fallback_aproximado: buscaResultado.fallback_aproximado && rows.length > 0,
          query_normalizada: buscaResultado.query_normalizada,
          tem_vinculo_externo: rows.some((r) => r.vinculo_steam_conhecido === true),
        };
      }
      res.status(200).json(payload);
    } catch (err) {
      console.error("Erro ao procurar jogos:", err);
      res.status(500).json({ error: 'Erro ao procurar os jogos no banco de dados.' });
    }
});

// Fase 2g: cadastrar jogo novo abre pra qualquer logado (sem apenasAdmin) —
// quem precisa do jogo cadastrado é quem vai tê-lo na biblioteca, não o admin.
// Editar/excluir jogo já existente (PUT/DELETE abaixo) continuam apenasAdmin:
// mexem em dado que outras pessoas já possuem, risco maior que só criar linha nova.
// Lacuna aceita conscientemente: sem fila de moderação ainda, o cadastro fica
// visível a todo mundo sem revisão — ok pros 3 usuários conhecidos hoje.
app.post('/jogos', autenticar, async (req, res) => {
  const { titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, generos, rawg_id, hltb_id } = req.body || {};
  if (!lancamento || lancamento === '') {
    return res.status(400).json({ error: "O campo 'Data de Lançamento' é obrigatório." });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const insertGameQuery = `
      INSERT INTO jogos(titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, rawg_id, hltb_id)
      VALUES($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *;
    `;
    const gameValues = [titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, rawg_id ?? null, hltb_id ?? null];
    const newGameResult = await client.query(insertGameQuery, gameValues);
    const newGame = newGameResult.rows[0];

    if (generos && generos.length > 0) {
      const insertGenresQuery = 'INSERT INTO jogo_generos(game_id, genero_id) VALUES ' + generos.map((_, i) => `($${2*i + 1}, $${2*i + 2})`).join(',');
      const genreValues = generos.flatMap(generoId => [newGame.id, generoId]);
      await client.query(insertGenresQuery, genreValues);
    }

    await client.query('COMMIT');
    res.status(201).json(newGame);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error("Erro ao adicionar jogo:", err);
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Esse jogo já está no catálogo (mesmo id de RAWG ou HowLongToBeat).' });
    }
    res.status(500).json({ error: 'Erro ao adicionar o jogo.' });
  } finally {
    client.release();
  }
});

app.put('/jogos/:id', autenticar, apenasAdmin, async (req, res) => {
  const { id } = req.params;
  const { titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, generos, rawg_id, hltb_id } = req.body || {};
  if (!lancamento || lancamento === '') {
    return res.status(400).json({ error: "O campo 'Data de Lançamento' é obrigatório." });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const updateGameQuery = `
      UPDATE jogos
      SET titulo = $1, plataforma = $2, lancamento = $3, gameplay_minutos = $4, metacritic = $5, capa = $6, rawg_id = $7, hltb_id = $8
      WHERE id = $9
      RETURNING *;
    `;
    const gameValues = [titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, rawg_id ?? null, hltb_id ?? null, id];
    const updatedGameResult = await client.query(updateGameQuery, gameValues);
    
    if (updatedGameResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Jogo não encontrado.' });
    }
    
    await client.query('DELETE FROM jogo_generos WHERE game_id = $1', [id]);
    if (generos && generos.length > 0) {
      const insertGenresQuery = 'INSERT INTO jogo_generos(game_id, genero_id) VALUES ' + generos.map((_, i) => `($${2*i + 1}, $${2*i + 2})`).join(',');
      const genreValues = generos.flatMap(generoId => [id, generoId]);
      await client.query(insertGenresQuery, genreValues);
    }
    
    await client.query('COMMIT');
    res.status(200).json(updatedGameResult.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error("Erro ao atualizar jogo:", err);
     if (err.code === '23505') {
      return res.status(409).json({ error: 'Esse jogo já está no catálogo (mesmo id de RAWG ou HowLongToBeat).' });
    }
    res.status(500).json({ error: 'Erro ao atualizar o jogo.' });
  } finally {
    client.release();
  }
});

app.delete('/jogos/:id', autenticar, apenasAdmin, async (req, res) => {
    const { id } = req.params;
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        await client.query('DELETE FROM importacoes_pendentes WHERE jogo_id = $1', [id]);
        await client.query('DELETE FROM jogo_generos WHERE game_id = $1', [id]);
        const result = await client.query('DELETE FROM jogos WHERE id = $1', [id]);
        await client.query('COMMIT');

        if (result.rowCount > 0) {
            res.status(204).send();
        } else {
            res.status(404).json({ error: 'Jogo não encontrado.' });
        }
    } catch (err) {
        await client.query('ROLLBACK');
        console.error("Erro ao deletar jogo:", err);
        res.status(500).json({ error: 'Erro ao deletar o jogo.' });
    } finally {
        client.release();
    }
});

// --- Comentários compartilhados por jogo — Issue #40 ---
// Reaproveita logs_jogo.comentarios (1 review/comentário por usuário por jogo)
// para listar as impressões de todos os usuários autenticados sobre um jogo,
// priorizando o próprio comentário no topo e ordenando os demais por atualização.
app.get('/jogos/:id/comentarios', autenticar, async (req, res) => {
  const jogoId = parseInt(req.params.id, 10);
  if (!Number.isInteger(jogoId) || jogoId <= 0) {
    return res.status(400).json({ error: 'jogo_id inválido.' });
  }

  try {
    const [jogoResult, comentariosResult, meuLogResult, minhasPossesResult] = await Promise.all([
      db.query(
        `SELECT
           j.id,
           j.titulo,
           j.plataforma,
           j.lancamento,
           j.gameplay_minutos,
           j.metacritic,
           j.capa,
           j.rawg_id,
           j.hltb_id,
           (SELECT array_agg(g.name) FROM generos g JOIN jogo_generos jg ON g.id = jg.genero_id WHERE jg.game_id = j.id) AS generos,
           (SELECT count(*)::int FROM logs_jogo lc WHERE lc.jogo_id = j.id AND lc.comentarios IS NOT NULL AND btrim(lc.comentarios) <> '') AS total_comentarios,
           (SELECT count(*)::int FROM logs_jogo ln WHERE ln.jogo_id = j.id AND ln.nota IS NOT NULL) AS total_avaliacoes,
           (SELECT ROUND(AVG(ln.nota), 1)::float FROM logs_jogo ln WHERE ln.jogo_id = j.id AND ln.nota IS NOT NULL) AS nota_media
         FROM jogos j
         WHERE j.id = $1`,
        [jogoId]
      ),
      db.query(
        `SELECT
           l.id,
           l.jogo_id,
           u.username,
           u.avatar_url,
           l.status,
           l.nota::float AS nota,
           l.progresso_minutos,
           l.data_inicio,
           l.data_termino,
           l.plataforma_id,
           pl.nome AS plataforma_nome,
           l.comentarios,
           l.created_at,
           l.updated_at,
           (l.usuario_id = $2) AS eh_meu
         FROM logs_jogo l
         JOIN usuarios u ON u.id = l.usuario_id
         LEFT JOIN plataformas pl ON pl.id = l.plataforma_id
         WHERE l.jogo_id = $1
           AND l.comentarios IS NOT NULL
           AND btrim(l.comentarios) <> ''
         ORDER BY (l.usuario_id = $2) DESC, l.updated_at DESC, l.id DESC`,
        [jogoId, req.usuario.id]
      ),
      db.query(
        `SELECT
           l.id,
           l.jogo_id,
           l.plataforma_id,
           pl.nome AS plataforma_nome,
           l.status,
           l.nota::float AS nota,
           l.progresso_minutos,
           l.data_inicio,
           l.data_termino,
           l.comentarios,
           l.created_at,
           l.updated_at
         FROM logs_jogo l
         LEFT JOIN plataformas pl ON pl.id = l.plataforma_id
         WHERE l.jogo_id = $1 AND l.usuario_id = $2`,
        [jogoId, req.usuario.id]
      ),
      db.query(
        `SELECT
           p.id AS posse_id,
           p.plataforma_id,
           pl.nome AS plataforma_nome,
           p.midia_fisica,
           p.data_aquisicao,
           p.identificador_externo,
           p.created_at
         FROM posses p
         JOIN plataformas pl ON pl.id = p.plataforma_id
         WHERE p.jogo_id = $1 AND p.usuario_id = $2
         ORDER BY pl.nome ASC`,
        [jogoId, req.usuario.id]
      ),
    ]);

    if (jogoResult.rows.length === 0) {
      return res.status(404).json({ error: 'Jogo não encontrado.' });
    }

    res.status(200).json({
      jogo: jogoResult.rows[0],
      comentarios: comentariosResult.rows.map((row) => ({
        ...row,
        avatar_url: row.avatar_url || null,
      })),
      meu_log: meuLogResult.rows[0] || null,
      minhas_posses: minhasPossesResult.rows,
    });
  } catch (err) {
    console.error('Erro ao buscar comentários do jogo:', err);
    res.status(500).json({ error: 'Erro ao buscar os comentários do jogo.' });
  }
});

// --- Biblioteca pessoal (posses) — Fase 2b da #1 ---

app.get('/plataformas', async (req, res) => {
  try {
    const result = await db.query('SELECT * FROM plataformas ORDER BY nome ASC');
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Erro ao procurar plataformas:', err);
    res.status(500).json({ error: 'Erro ao procurar as plataformas.' });
  }
});

// Sincroniza em uma única transação todas as posses do usuário para um jogo
// (diff por plataforma_id): remove apenas as desmarcadas, atualiza apenas
// midia_fisica/data_aquisicao nas mantidas (preservando identificador_externo
// da Steam e created_at) e insere apenas as novas. Aceita array vazio para
// remover o jogo de todas as plataformas da própria biblioteca.
app.put('/posses/jogo/:jogo_id', autenticar, async (req, res) => {
  const jogoId = parseInt(req.params.jogo_id, 10);
  if (!Number.isInteger(jogoId) || jogoId <= 0) {
    return res.status(400).json({ error: 'jogo_id inválido.' });
  }

  const { posses } = req.body || {};
  if (!Array.isArray(posses)) {
    return res.status(400).json({ error: 'O campo posses deve ser um array.' });
  }

  const vistos = new Set();
  const itensNormalizados = [];
  for (const item of posses) {
    if (!item || typeof item !== 'object') {
      return res.status(400).json({ error: 'Cada item de posses deve ser um objeto.' });
    }
    const rawPlat = item.plataforma_id;
    const platId = (typeof rawPlat === 'number' || (typeof rawPlat === 'string' && rawPlat.trim() !== '')) ? Number(rawPlat) : NaN;
    if (!Number.isInteger(platId) || platId <= 0) {
      return res.status(400).json({ error: 'plataforma_id inválido em posses.' });
    }
    if (vistos.has(platId)) {
      return res.status(400).json({ error: 'Não é permitido repetir a mesma plataforma.' });
    }
    if (item.midia_fisica !== undefined && typeof item.midia_fisica !== 'boolean') {
      return res.status(400).json({ error: 'midia_fisica deve ser um valor booleano.' });
    }
    let dataVal = null;
    if (item.data_aquisicao !== undefined && item.data_aquisicao !== null && item.data_aquisicao !== '') {
      if (typeof item.data_aquisicao !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.data_aquisicao)) {
        return res.status(400).json({ error: 'data_aquisicao deve estar no formato YYYY-MM-DD.' });
      }
      dataVal = item.data_aquisicao;
    }
    vistos.add(platId);
    itensNormalizados.push({
      plataforma_id: platId,
      midia_fisica: item.midia_fisica === true,
      data_aquisicao: dataVal,
    });
  }

  const client = await db.getClient();
  try {
    await client.query('BEGIN');

    const jogoRes = await client.query('SELECT id FROM jogos WHERE id = $1', [jogoId]);
    if (jogoRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Jogo não encontrado.' });
    }

    const atuaisRes = await client.query(
      'SELECT id, plataforma_id FROM posses WHERE usuario_id = $1 AND jogo_id = $2 FOR UPDATE',
      [req.usuario.id, jogoId]
    );
    const existentesPorPlat = new Map(atuaisRes.rows.map((r) => [r.plataforma_id, r.id]));

    const paraRemover = atuaisRes.rows
      .map((r) => r.plataforma_id)
      .filter((platId) => !vistos.has(platId));

    if (paraRemover.length > 0) {
      await client.query(
        'DELETE FROM posses WHERE usuario_id = $1 AND jogo_id = $2 AND plataforma_id = ANY($3::int[])',
        [req.usuario.id, jogoId, paraRemover]
      );
    }

    for (const item of itensNormalizados) {
      const posseExistenteId = existentesPorPlat.get(item.plataforma_id);
      if (posseExistenteId) {
        await client.query(
          'UPDATE posses SET midia_fisica = $1, data_aquisicao = $2 WHERE id = $3',
          [item.midia_fisica, item.data_aquisicao, posseExistenteId]
        );
      } else {
        await client.query(
          'INSERT INTO posses (usuario_id, jogo_id, plataforma_id, midia_fisica, data_aquisicao) VALUES ($1, $2, $3, $4, $5)',
          [req.usuario.id, jogoId, item.plataforma_id, item.midia_fisica, item.data_aquisicao]
        );
      }
    }

    const finalRes = await client.query(
      `SELECT
         p.id AS posse_id,
         p.plataforma_id,
         pl.nome AS plataforma_nome,
         p.midia_fisica,
         p.data_aquisicao,
         p.identificador_externo,
         p.created_at
       FROM posses p
       JOIN plataformas pl ON pl.id = p.plataforma_id
       WHERE p.usuario_id = $1 AND p.jogo_id = $2
       ORDER BY pl.nome ASC`,
      [req.usuario.id, jogoId]
    );

    await client.query('COMMIT');
    res.status(200).json({ jogo_id: jogoId, posses: finalRes.rows });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Plataforma inexistente.' });
    }
    if (err.code === '22007' || err.code === '22008') {
      return res.status(400).json({ error: 'data_aquisicao inválida.' });
    }
    console.error('Erro ao sincronizar posses do jogo:', err);
    res.status(500).json({ error: 'Erro ao atualizar as plataformas do jogo.' });
  } finally {
    client.release();
  }
});

// Sem apenasAdmin: gerir a própria biblioteca é ação de qualquer usuário logado.
app.post('/posses', autenticar, async (req, res) => {
  const { jogo_id, plataforma_id, data_aquisicao, midia_fisica } = req.body || {};
  if (!jogo_id || !plataforma_id) {
    return res.status(400).json({ error: 'jogo_id e plataforma_id são obrigatórios.' });
  }
  if (midia_fisica !== undefined && typeof midia_fisica !== 'boolean') {
    return res.status(400).json({ error: 'midia_fisica deve ser um valor booleano.' });
  }
  const midiaFisicaVal = midia_fisica === true;
  try {
    const result = await db.query(
      'INSERT INTO posses (usuario_id, jogo_id, plataforma_id, data_aquisicao, midia_fisica) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [req.usuario.id, jogo_id, plataforma_id, data_aquisicao || null, midiaFisicaVal]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Você já tem esse jogo cadastrado nessa plataforma.' });
    }
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Jogo ou plataforma inexistente.' });
    }
    console.error('Erro ao criar posse:', err);
    res.status(500).json({ error: 'Erro ao adicionar o jogo à biblioteca.' });
  }
});

// Issue #44: permite atualizar midia_fisica (e opcionalmente data_aquisicao)
// de uma posse própria sem precisar excluir e readicionar o jogo.
app.patch('/posses/:id', autenticar, async (req, res) => {
  const posseId = parseInt(req.params.id, 10);
  if (!Number.isInteger(posseId) || posseId <= 0) {
    return res.status(400).json({ error: 'id de posse inválido.' });
  }

  const { midia_fisica, data_aquisicao } = req.body || {};
  const sets = [];
  const params = [];

  if (midia_fisica !== undefined) {
    if (typeof midia_fisica !== 'boolean') {
      return res.status(400).json({ error: 'midia_fisica deve ser um valor booleano.' });
    }
    params.push(midia_fisica);
    sets.push(`midia_fisica = $${params.length}`);
  }

  if (data_aquisicao !== undefined) {
    params.push(data_aquisicao || null);
    sets.push(`data_aquisicao = $${params.length}`);
  }

  if (sets.length === 0) {
    return res.status(400).json({ error: 'Informe ao menos um campo para atualizar (midia_fisica ou data_aquisicao).' });
  }

  try {
    params.push(posseId, req.usuario.id);
    const result = await db.query(
      `UPDATE posses SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND usuario_id = $${params.length} RETURNING *`,
      params
    );
    if (result.rowCount > 0) {
      return res.status(200).json(result.rows[0]);
    }
    const existe = await db.query('SELECT id FROM posses WHERE id = $1', [posseId]);
    if (existe.rows.length === 0) {
      return res.status(404).json({ error: 'Posse não encontrada.' });
    }
    return res.status(403).json({ error: 'Você só pode editar posses da sua própria biblioteca.' });
  } catch (err) {
    console.error('Erro ao atualizar posse:', err);
    res.status(500).json({ error: 'Erro ao atualizar a posse.' });
  }
});

app.delete('/posses/:id', autenticar, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.query('DELETE FROM posses WHERE id = $1 AND usuario_id = $2', [id, req.usuario.id]);
    if (result.rowCount > 0) {
      return res.status(204).send();
    }
    // O delete acima não diferencia "não existe" de "existe mas não é seu" — só
    // consulta de novo (sem o filtro de dono) pra decidir entre 404 e 403.
    const existe = await db.query('SELECT id FROM posses WHERE id = $1', [id]);
    if (existe.rows.length === 0) {
      return res.status(404).json({ error: 'Posse não encontrada.' });
    }
    return res.status(403).json({ error: 'Você só pode remover posses da sua própria biblioteca.' });
  } catch (err) {
    console.error('Erro ao deletar posse:', err);
    res.status(500).json({ error: 'Erro ao remover o jogo da biblioteca.' });
  }
});

// --- Log individual por jogo estilo Yamtrack — Issue #5 ---
// Desacoplado de `posses` (UNIQUE por usuario_id, jogo_id): permite registrar
// status, nota (0–10 com 1 casa decimal), progresso_minutos, data_inicio,
// data_termino, comentarios e plataforma_id tanto para jogos da própria
// biblioteca/família quanto para jogos sem posse (ex: Master System, SNES).

const STATUS_LOG_VALIDOS = ['planejando', 'em_andamento', 'concluido', 'pausado', 'abandonado'];

app.put('/logs-jogo/:jogo_id', autenticar, async (req, res) => {
  const jogoId = parseInt(req.params.jogo_id, 10);
  if (!Number.isInteger(jogoId) || jogoId <= 0) {
    return res.status(400).json({ error: 'jogo_id inválido.' });
  }

  const {
    status,
    nota,
    progresso_minutos,
    data_inicio,
    data_termino,
    comentarios,
    plataforma_id,
  } = req.body || {};

  if (!status || !STATUS_LOG_VALIDOS.includes(status)) {
    return res.status(400).json({
      error: `status é obrigatório e deve ser um de: ${STATUS_LOG_VALIDOS.join(', ')}.`,
    });
  }

  let notaVal = null;
  if (nota !== undefined && nota !== null && nota !== '') {
    const parsedNota = Number(nota);
    if (!Number.isFinite(parsedNota) || parsedNota < 0 || parsedNota > 10) {
      return res.status(400).json({ error: 'nota deve ser um número entre 0 e 10.' });
    }
    notaVal = Math.round(parsedNota * 10) / 10;
  }

  let progressoVal = null;
  if (progresso_minutos !== undefined && progresso_minutos !== null && progresso_minutos !== '') {
    const parsedProg = Number(progresso_minutos);
    if (!Number.isInteger(parsedProg) || parsedProg < 0) {
      return res.status(400).json({ error: 'progresso_minutos deve ser um número inteiro maior ou igual a 0.' });
    }
    progressoVal = parsedProg;
  }

  let plataformaIdVal = null;
  if (plataforma_id !== undefined && plataforma_id !== null && plataforma_id !== '') {
    const parsedPlat = Number(plataforma_id);
    if (!Number.isInteger(parsedPlat) || parsedPlat <= 0) {
      return res.status(400).json({ error: 'plataforma_id inválido.' });
    }
    plataformaIdVal = parsedPlat;
  }

  const dataInicioVal = data_inicio || null;
  const dataTerminoVal = data_termino || null;
  const comentariosVal =
    typeof comentarios === 'string' && comentarios.trim() !== '' ? comentarios.trim() : null;

  try {
    const result = await db.query(
      `INSERT INTO logs_jogo (
         usuario_id, jogo_id, plataforma_id, status, nota, progresso_minutos,
         data_inicio, data_termino, comentarios, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (usuario_id, jogo_id) DO UPDATE SET
         plataforma_id = EXCLUDED.plataforma_id,
         status = EXCLUDED.status,
         nota = EXCLUDED.nota,
         progresso_minutos = EXCLUDED.progresso_minutos,
         data_inicio = EXCLUDED.data_inicio,
         data_termino = EXCLUDED.data_termino,
         comentarios = EXCLUDED.comentarios,
         updated_at = now()
       RETURNING
         id, usuario_id, jogo_id, plataforma_id, status,
         nota::float AS nota, progresso_minutos, data_inicio, data_termino,
         comentarios, created_at, updated_at`,
      [
        req.usuario.id,
        jogoId,
        plataformaIdVal,
        status,
        notaVal,
        progressoVal,
        dataInicioVal,
        dataTerminoVal,
        comentariosVal,
      ]
    );
    res.status(200).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Jogo ou plataforma inexistente.' });
    }
    console.error('Erro ao salvar log de jogo:', err);
    res.status(500).json({ error: 'Erro ao salvar o registro do jogo.' });
  }
});

app.delete('/logs-jogo/:jogo_id', autenticar, async (req, res) => {
  const jogoId = parseInt(req.params.jogo_id, 10);
  if (!Number.isInteger(jogoId) || jogoId <= 0) {
    return res.status(400).json({ error: 'jogo_id inválido.' });
  }
  try {
    const result = await db.query(
      'DELETE FROM logs_jogo WHERE usuario_id = $1 AND jogo_id = $2',
      [req.usuario.id, jogoId]
    );
    if (result.rowCount > 0) {
      return res.status(204).send();
    }
    return res.status(404).json({ error: 'Registro de jogo não encontrado.' });
  } catch (err) {
    console.error('Erro ao remover log de jogo:', err);
    res.status(500).json({ error: 'Erro ao remover o registro do jogo.' });
  }
});

// Consulta central da Fase 2c, estendida na Fase 3 do #1 (fechada depois do
// #3): além de WHERE p.usuario_id = :eu, inclui as posses de quem tem vínculo
// familiar aceito comigo — biblioteca efetiva, mesmo padrão do #3
// (membrosEfetivaSql, abaixo). Diferente do perfil, aqui a origem DEVE
// aparecer (origem_username) — é a minha própria tela, faz sentido saber de
// quem veio cada jogo emprestado.
// GET /jogos permanece intacto, servindo de busca do catálogo pro
// autocomplete de "adicionar à biblioteca" (Fase 2d).
//
// Consolidação por `jogo_id` (1 card por jogo): prioriza posse própria (se eu
// tiver 2+ plataformas, retorna 1 card com `minhas_posses` contendo todas as
// minhas cópias ordenadas por nome, mantendo `posse_id`/campos legados da
// primeira posse para retrocompatibilidade), senão 1 card do familiar, senão
// `sem_posse = true` quando existir apenas `logs_jogo`.
//
// `donos` continua carregando TODAS as posses daquele jogo entre os membros
// efetivos — alimenta o selo "Ricardo + Larissa", as plataformas quando o jogo
// é só do familiar e o filtro "só duplicados" (#21, que conta usuario_id
// distintos, não o tamanho do array).
app.get('/biblioteca', autenticar, async (req, res) => {
  try {
    const result = await db.query(
      `WITH membros AS (${membrosEfetivaSql(1)}),
            posses_efetivas AS (
              SELECT
                p.id AS posse_id,
                p.usuario_id,
                p.jogo_id,
                p.data_aquisicao,
                p.midia_fisica,
                p.identificador_externo,
                p.created_at AS posse_created_at,
                pl.id AS plataforma_id,
                pl.nome AS plataforma_nome,
                u.username
              FROM posses p
              JOIN membros m ON m.usuario_id = p.usuario_id
              JOIN usuarios u ON u.id = p.usuario_id
              JOIN plataformas pl ON pl.id = p.plataforma_id
            ),
            minhas_posses_por_jogo AS (
              SELECT
                jogo_id,
                jsonb_agg(jsonb_build_object(
                  'posse_id', posse_id,
                  'plataforma_id', plataforma_id,
                  'plataforma_nome', plataforma_nome,
                  'midia_fisica', midia_fisica,
                  'data_aquisicao', data_aquisicao,
                  'identificador_externo', identificador_externo
                ) ORDER BY plataforma_nome ASC) AS minhas_posses
              FROM posses_efetivas
              WHERE usuario_id = $1
              GROUP BY jogo_id
            ),
            donos_por_jogo AS (
              SELECT
                jogo_id,
                jsonb_agg(jsonb_build_object(
                  'usuario_id', usuario_id,
                  'username', username,
                  'posse_id', posse_id,
                  'plataforma_id', plataforma_id,
                  'plataforma_nome', plataforma_nome,
                  'midia_fisica', midia_fisica
                ) ORDER BY (usuario_id = $1) DESC, username, plataforma_nome) AS donos
              FROM posses_efetivas
              GROUP BY jogo_id
            ),
            cartoes AS (
              SELECT
                posse_id, usuario_id, jogo_id, data_aquisicao, midia_fisica, posse_created_at,
                plataforma_id, plataforma_nome, username, false AS sem_posse
              FROM (
                SELECT DISTINCT ON (jogo_id) *
                FROM posses_efetivas
                WHERE usuario_id = $1
                ORDER BY jogo_id, plataforma_nome ASC
              ) minhas_consolidadas
              UNION ALL
              SELECT
                posse_id, usuario_id, jogo_id, data_aquisicao, midia_fisica, posse_created_at,
                plataforma_id, plataforma_nome, username, false AS sem_posse
              FROM (
                SELECT DISTINCT ON (jogo_id) *
                FROM posses_efetivas
                WHERE jogo_id NOT IN (SELECT jogo_id FROM posses_efetivas WHERE usuario_id = $1)
                ORDER BY jogo_id, username, plataforma_nome ASC
              ) so_do_familiar
              UNION ALL
              SELECT
                NULL::int AS posse_id,
                l.usuario_id,
                l.jogo_id,
                NULL::date AS data_aquisicao,
                false AS midia_fisica,
                l.created_at AS posse_created_at,
                pl_l.id AS plataforma_id,
                pl_l.nome AS plataforma_nome,
                NULL::varchar AS username,
                true AS sem_posse
              FROM logs_jogo l
              LEFT JOIN plataformas pl_l ON pl_l.id = l.plataforma_id
              WHERE l.usuario_id = $1
                AND l.jogo_id NOT IN (SELECT jogo_id FROM posses_efetivas)
            )
       SELECT
         c.posse_id,
         c.data_aquisicao,
         c.midia_fisica,
         c.posse_created_at,
         c.plataforma_id,
         c.plataforma_nome,
         c.sem_posse,
         j.id AS jogo_id,
         j.titulo,
         j.lancamento,
         j.gameplay_minutos,
         j.metacritic,
         j.capa,
         j.plataforma,
         j.rawg_id,
         j.hltb_id,
         CASE WHEN c.usuario_id = $1 THEN NULL ELSE c.username END AS origem_username,
         COALESCE(mp.minhas_posses, '[]'::jsonb) AS minhas_posses,
         COALESCE(d.donos, '[]'::jsonb) AS donos,
         l.status AS log_status,
         l.nota::float AS log_nota,
         l.progresso_minutos AS log_progresso_minutos,
         l.data_inicio AS log_data_inicio,
         l.data_termino AS log_data_termino,
         l.comentarios AS log_comentarios,
         l.plataforma_id AS log_plataforma_id,
         pl_log.nome AS log_plataforma_nome,
         (SELECT array_agg(g.name) FROM generos g JOIN jogo_generos jg ON g.id = jg.genero_id WHERE jg.game_id = j.id) AS generos,
         (SELECT count(*)::int FROM logs_jogo lc WHERE lc.jogo_id = j.id AND lc.comentarios IS NOT NULL AND btrim(lc.comentarios) <> '') AS total_comentarios
       FROM cartoes c
       JOIN jogos j ON j.id = c.jogo_id
       LEFT JOIN minhas_posses_por_jogo mp ON mp.jogo_id = c.jogo_id
       LEFT JOIN donos_por_jogo d ON d.jogo_id = c.jogo_id
       LEFT JOIN logs_jogo l ON l.jogo_id = c.jogo_id AND l.usuario_id = $1
       LEFT JOIN plataformas pl_log ON pl_log.id = l.plataforma_id
       ORDER BY j.titulo ASC`,
      [req.usuario.id]
    );
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Erro ao procurar biblioteca:', err);
    res.status(500).json({ error: 'Erro ao procurar a biblioteca.' });
  }
});

// --- Vínculos entre pessoas (amizade / familiar) — Fase 3b da #3 ---
// Máquina de estados: alguém pede (pendente), o outro aceita/recusa. Convite
// reverso pendente (B já pediu pra A, A pede pra B) vira aceite em vez de um
// segundo registro. Direção só importa no convite — uma vez aceito, o vínculo
// é simétrico (os dois lados enxergam igual). Desenho completo na wiki
// ("Perfil do usuário").

const TIPOS_VINCULO = ['amizade', 'familiar'];

app.post('/vinculos', autenticar, async (req, res) => {
  const { destinatario_id, tipo } = req.body || {};
  if (!destinatario_id || !TIPOS_VINCULO.includes(tipo)) {
    return res.status(400).json({ error: 'destinatario_id e tipo (amizade|familiar) são obrigatórios.' });
  }
  if (destinatario_id === req.usuario.id) {
    return res.status(400).json({ error: 'Não é possível criar um vínculo consigo mesmo.' });
  }
  try {
    // Contas de administrador (curadoria) não participam da rede social.
    const [solicitanteAdmin, destResult] = await Promise.all([
      verificarIsAdmin(req.usuario.id),
      db.query('SELECT id, is_admin FROM usuarios WHERE id = $1', [destinatario_id]),
    ]);
    if (solicitanteAdmin) {
      return res.status(403).json({ error: 'Contas de administrador não participam de vínculos sociais.' });
    }
    const destinatario = destResult.rows[0];
    if (!destinatario) {
      return res.status(400).json({ error: 'Usuário destinatário inexistente.' });
    }
    if (destinatario.is_admin) {
      return res.status(404).json({ error: 'Usuário destinatário não encontrado.' });
    }

    // Convite reverso: se a outra pessoa já tem um pedido pendente pra mim
    // (mesmo tipo), pedir de volta aceita o dela em vez de criar um segundo
    // registro — evita duas linhas espelhadas representando a mesma relação.
    const reverso = await db.query(
      `SELECT * FROM vinculos
       WHERE solicitante_id = $1 AND destinatario_id = $2 AND tipo = $3 AND status = 'pendente'`,
      [destinatario_id, req.usuario.id, tipo]
    );
    if (reverso.rows.length > 0) {
      const aceito = await db.query(
        `UPDATE vinculos SET status = 'aceito', resolved_at = now() WHERE id = $1 RETURNING *`,
        [reverso.rows[0].id]
      );
      return res.status(200).json(aceito.rows[0]);
    }

    // Já existe um registro entre esses dois, nesse tipo — em QUALQUER direção?
    // A UNIQUE é por par (0008), não por direção, então também não distingue
    // por status — sem esta checagem, um pedido recusado uma vez ficaria
    // bloqueado (23505) pra sempre entre esses dois, mesmo a pessoa querendo
    // tentar de novo.
    const existente = await db.query(
      `SELECT * FROM vinculos
       WHERE tipo = $3
         AND ((solicitante_id = $1 AND destinatario_id = $2) OR (solicitante_id = $2 AND destinatario_id = $1))`,
      [req.usuario.id, destinatario_id, tipo]
    );
    if (existente.rows.length > 0) {
      const atual = existente.rows[0];
      if (atual.status !== 'recusado') {
        return res.status(409).json({ error: 'Já existe um pedido desse tipo entre vocês.' });
      }
      // Recusado antes (em qualquer direção): reabre o mesmo registro em vez de
      // criar um segundo (o par é único no banco, não teria como criar de
      // qualquer forma) — solicitante/destinatario são atualizados pra refletir
      // quem está pedindo agora, já que pode ser a direção oposta da vez anterior.
      const reaberto = await db.query(
        `UPDATE vinculos SET status = 'pendente', solicitante_id = $1, destinatario_id = $2, created_at = now(), resolved_at = NULL WHERE id = $3 RETURNING *`,
        [req.usuario.id, destinatario_id, atual.id]
      );
      return res.status(201).json(reaberto.rows[0]);
    }

    const result = await db.query(
      `INSERT INTO vinculos (solicitante_id, destinatario_id, tipo) VALUES ($1, $2, $3) RETURNING *`,
      [req.usuario.id, destinatario_id, tipo]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Já existe um pedido desse tipo entre vocês.' });
    }
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Usuário destinatário inexistente.' });
    }
    if (err.code === '23514') {
      return res.status(400).json({ error: 'Vínculo inválido.' });
    }
    console.error('Erro ao criar vínculo:', err);
    res.status(500).json({ error: 'Erro ao criar o vínculo.' });
  }
});

// Aceitar/recusar (só o destinatário) ou cancelar um pedido próprio (só o
// solicitante) — cancelar é só "recusar" visto do outro lado; não existe um
// status separado de "cancelado" (o CHECK da 0007 só permite pendente/
// aceito/recusado, de propósito, pra não multiplicar estado sem necessidade).
app.patch('/vinculos/:id', autenticar, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body || {};
  if (!['aceito', 'recusado'].includes(status)) {
    return res.status(400).json({ error: "status deve ser 'aceito' ou 'recusado'." });
  }
  try {
    const existente = await db.query('SELECT * FROM vinculos WHERE id = $1', [id]);
    if (existente.rows.length === 0) {
      return res.status(404).json({ error: 'Vínculo não encontrado.' });
    }
    const vinculo = existente.rows[0];
    if (vinculo.status !== 'pendente') {
      return res.status(409).json({ error: 'Este vínculo já foi resolvido.' });
    }

    const souDestinatario = vinculo.destinatario_id === req.usuario.id;
    const souSolicitante = vinculo.solicitante_id === req.usuario.id;
    if (status === 'aceito' && !souDestinatario) {
      return res.status(403).json({ error: 'Só o destinatário pode aceitar o pedido.' });
    }
    if (status === 'recusado' && !souDestinatario && !souSolicitante) {
      return res.status(403).json({ error: 'Você não faz parte deste vínculo.' });
    }

    const result = await db.query(
      `UPDATE vinculos SET status = $1, resolved_at = now() WHERE id = $2 RETURNING *`,
      [status, id]
    );
    res.status(200).json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao atualizar vínculo:', err);
    res.status(500).json({ error: 'Erro ao atualizar o vínculo.' });
  }
});

// Desfazer um vínculo já aceito (qualquer um dos dois lados) — "desamizar" ou
// desfazer o vínculo familiar. Um pedido ainda pendente se cancela via PATCH,
// não aqui (ver comentário acima).
app.delete('/vinculos/:id', autenticar, async (req, res) => {
  const { id } = req.params;
  try {
    const existente = await db.query('SELECT * FROM vinculos WHERE id = $1', [id]);
    if (existente.rows.length === 0) {
      return res.status(404).json({ error: 'Vínculo não encontrado.' });
    }
    const vinculo = existente.rows[0];
    if (vinculo.solicitante_id !== req.usuario.id && vinculo.destinatario_id !== req.usuario.id) {
      return res.status(403).json({ error: 'Você não faz parte deste vínculo.' });
    }
    if (vinculo.status !== 'aceito') {
      return res
        .status(400)
        .json({ error: 'Só é possível desfazer um vínculo aceito — peça pra cancelar/recusar via PATCH.' });
    }
    await db.query('DELETE FROM vinculos WHERE id = $1', [id]);
    res.status(204).send();
  } catch (err) {
    console.error('Erro ao desfazer vínculo:', err);
    res.status(500).json({ error: 'Erro ao desfazer o vínculo.' });
  }
});

app.get('/vinculos/pendentes', autenticar, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT v.*, u.username AS solicitante_username, u.avatar_url AS solicitante_avatar_url
       FROM vinculos v
       JOIN usuarios u ON u.id = v.solicitante_id
       WHERE v.destinatario_id = $1 AND v.status = 'pendente'
       ORDER BY v.created_at ASC`,
      [req.usuario.id]
    );
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Erro ao buscar vínculos pendentes:', err);
    res.status(500).json({ error: 'Erro ao buscar solicitações pendentes.' });
  }
});

// --- Importador por plataforma — Fase 4b da #4 ---

// Lista as contas de plataforma já vinculadas pelo usuário — usado pelo
// frontend (4e) pra saber se mostra "vincular" ou "atualizar/importar".
app.get('/contas-plataforma', autenticar, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ca.*, p.nome AS plataforma_nome
       FROM contas_plataforma ca
       JOIN plataformas p ON p.id = ca.plataforma_id
       WHERE ca.usuario_id = $1`,
      [req.usuario.id]
    );
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Erro ao procurar contas de plataforma:', err);
    res.status(500).json({ error: 'Erro ao procurar as contas vinculadas.' });
  }
});

// --- Perfil do usuário — Fase 3b-ii da #3 e Issue #34 (avatar_url + bio) ---
// GET /perfil/me: dados básicos do próprio usuário logado (username, bio, avatar_url).
// PATCH /perfil: atualiza avatar_url e/ou bio do próprio usuário logado.
// GET /usuarios/:username/perfil: cabeçalho (username, bio, avatar_url, contadores).
// GET /usuarios/:username/biblioteca: biblioteca EFETIVA da pessoa (posses
// próprias + as que entram por vínculo familiar aceito), sem revelar de qual
// conta cada jogo veio — só a plataforma (ver "Testes" na wiki: não-vazamento
// de origem é o ponto que mais importa aqui). ?em_comum=true recorta pra
// interseção com a minha biblioteca efetiva, exigindo amizade aceita.

const AVATAR_DATA_URL_REGEX = /^data:image\/(?:webp|jpeg|jpg|png|gif);base64,[A-Za-z0-9+/=]+$/;
const AVATAR_HTTP_URL_REGEX = /^https?:\/\/[^\s"'<>]+$/i;
const MAX_AVATAR_URL_LENGTH = 150 * 1024; // 150 KB (suficiente para 256x256 WebP/JPEG/PNG base64)
const MAX_BIO_LENGTH = 300;

function validarAvatarUrl(valor) {
  if (valor === null || valor === '') return { ok: true, valor: null };
  if (typeof valor !== 'string') {
    return { ok: false, error: 'avatar_url deve ser uma string ou null.' };
  }
  const limpo = valor.trim();
  if (!limpo) return { ok: true, valor: null };
  if (limpo.length > MAX_AVATAR_URL_LENGTH) {
    return { ok: false, error: 'A imagem excede o tamanho máximo permitido (150 KB).' };
  }
  if (!AVATAR_HTTP_URL_REGEX.test(limpo) && !AVATAR_DATA_URL_REGEX.test(limpo)) {
    return { ok: false, error: 'avatar_url deve ser uma URL http(s) válida ou imagem codificada em Data URL (webp, jpeg, png, gif).' };
  }
  return { ok: true, valor: limpo };
}

function validarBio(valor) {
  if (valor === null || valor === '') return { ok: true, valor: null };
  if (typeof valor !== 'string') {
    return { ok: false, error: 'bio deve ser uma string ou null.' };
  }
  const limpo = valor.trim();
  if (!limpo) return { ok: true, valor: null };
  if (limpo.length > MAX_BIO_LENGTH) {
    return { ok: false, error: `A bio deve ter no máximo ${MAX_BIO_LENGTH} caracteres.` };
  }
  return { ok: true, valor: limpo };
}

app.get('/perfil/me', autenticar, async (req, res) => {
  try {
    const result = await db.query(
      'SELECT id, username, bio, avatar_url FROM usuarios WHERE id = $1',
      [req.usuario.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Usuário não encontrado.' });
    }
    res.status(200).json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao buscar perfil próprio:', err);
    res.status(500).json({ error: 'Erro ao buscar dados do perfil.' });
  }
});

app.patch('/perfil', autenticar, async (req, res) => {
  const body = req.body || {};
  const temAvatar = Object.prototype.hasOwnProperty.call(body, 'avatar_url');
  const temBio = Object.prototype.hasOwnProperty.call(body, 'bio');

  if (!temAvatar && !temBio) {
    return res.status(400).json({ error: 'Informe avatar_url e/ou bio para atualizar.' });
  }

  const sets = [];
  const valores = [];
  let idx = 1;

  if (temAvatar) {
    const validacaoAvatar = validarAvatarUrl(body.avatar_url);
    if (!validacaoAvatar.ok) {
      return res.status(400).json({ error: validacaoAvatar.error });
    }
    sets.push(`avatar_url = $${idx++}`);
    valores.push(validacaoAvatar.valor);
  }

  if (temBio) {
    const validacaoBio = validarBio(body.bio);
    if (!validacaoBio.ok) {
      return res.status(400).json({ error: validacaoBio.error });
    }
    sets.push(`bio = $${idx++}`);
    valores.push(validacaoBio.valor);
  }

  valores.push(req.usuario.id);

  try {
    const result = await db.query(
      `UPDATE usuarios SET ${sets.join(', ')} WHERE id = $${idx} RETURNING id, username, bio, avatar_url`,
      valores
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Usuário não encontrado.' });
    }
    res.status(200).json(result.rows[0]);
  } catch (err) {
    console.error('Erro ao atualizar perfil:', err);
    res.status(500).json({ error: 'Erro ao atualizar o perfil.' });
  }
});

// Busca de usuários autenticada (autocomplete no cabeçalho):
// exclui o próprio usuário logado, permite busca case-insensitive por
// substring em username (ou listagem inicial quando q está vazio), retorna
// total_jogos (posses próprias) e vínculos ativos/pendentes com o visitante.
app.get('/usuarios', autenticar, async (req, res) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 50) : '';
  const rawLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 20;

  try {
    const baseSelect = `
      SELECT
        u.id,
        u.username,
        u.avatar_url,
        (SELECT count(DISTINCT p.jogo_id)::int FROM posses p WHERE p.usuario_id = u.id) AS total_jogos,
        va.id AS va_id,
        va.status AS va_status,
        va.solicitante_id AS va_solicitante_id,
        va.destinatario_id AS va_destinatario_id,
        vf.id AS vf_id,
        vf.status AS vf_status,
        vf.solicitante_id AS vf_solicitante_id,
        vf.destinatario_id AS vf_destinatario_id,
        COUNT(*) OVER()::int AS total_geral
      FROM usuarios u
      LEFT JOIN vinculos va
        ON va.tipo = 'amizade'
       AND va.status IN ('aceito', 'pendente')
       AND va.par_menor_id = LEAST($1, u.id)
       AND va.par_maior_id = GREATEST($1, u.id)
      LEFT JOIN vinculos vf
        ON vf.tipo = 'familiar'
       AND vf.status IN ('aceito', 'pendente')
       AND vf.par_menor_id = LEAST($1, u.id)
       AND vf.par_maior_id = GREATEST($1, u.id)
      WHERE u.id <> $1
        AND u.is_admin = false
    `;

    let result;
    if (q) {
      const escapedQ = q.replace(/[\\%_]/g, '\\$&');
      const likePrefix = `${escapedQ}%`;
      const likeContains = `%${escapedQ}%`;
      result = await db.query(
        `${baseSelect}
         AND u.username ILIKE $4 ESCAPE '\\'
         ORDER BY
           (LOWER(u.username) = LOWER($2)) DESC,
           (LOWER(u.username) LIKE LOWER($3) ESCAPE '\\') DESC,
           LOWER(u.username) ASC,
           u.id ASC
         LIMIT $5`,
        [req.usuario.id, q, likePrefix, likeContains, limit]
      );
    } else {
      result = await db.query(
        `${baseSelect}
         ORDER BY LOWER(u.username) ASC, u.id ASC
         LIMIT $2`,
        [req.usuario.id, limit]
      );
    }

    const total = result.rows.length > 0 ? result.rows[0].total_geral : 0;
    const usuarios = result.rows.map((r) => ({
      id: r.id,
      username: r.username,
      avatar_url: r.avatar_url || null,
      total_jogos: r.total_jogos,
      vinculo_amizade: r.va_id
        ? {
            id: r.va_id,
            status: r.va_status,
            solicitante_id: r.va_solicitante_id,
            destinatario_id: r.va_destinatario_id,
          }
        : null,
      vinculo_familiar: r.vf_id
        ? {
            id: r.vf_id,
            status: r.vf_status,
            solicitante_id: r.vf_solicitante_id,
            destinatario_id: r.vf_destinatario_id,
          }
        : null,
    }));

    res.status(200).json({ usuarios, total, limit });
  } catch (err) {
    console.error('Erro ao buscar usuários:', err);
    res.status(500).json({ error: 'Erro ao buscar usuários.' });
  }
});

app.get('/usuarios/:username/perfil', autenticar, async (req, res) => {
  const { username } = req.params;
  try {
    const usuarioResult = await db.query('SELECT id, username, bio, avatar_url FROM usuarios WHERE username = $1 AND is_admin = false', [username]);
    if (usuarioResult.rows.length === 0) {
      return res.status(404).json({ error: 'Usuário não encontrado.' });
    }
    const dono = usuarioResult.rows[0];

    // Relação entre QUEM ESTÁ VENDO (req.usuario.id) e o dono do perfil — é o
    // que o frontend precisa pra desenhar o botão de ação ("Adicionar amigo"
    // vs. "Solicitação enviada" vs. "Aceitar", conforme quem foi o
    // solicitante). Addendum achado ao desenhar a 3c: sem isso o perfil não
    // dava pra saber o estado do vínculo com quem está olhando.
    const VINCULO_COM_VISITANTE_SQL = `
      SELECT id, status, solicitante_id, destinatario_id FROM vinculos
      WHERE tipo = $3
        AND ((solicitante_id = $1 AND destinatario_id = $2) OR (solicitante_id = $2 AND destinatario_id = $1))
      ORDER BY (status <> 'recusado') DESC, created_at DESC
      LIMIT 1
    `;

    const [jogos, amigos, familia, vinculoAmizade, vinculoFamiliar] = await Promise.all([
      db.query('SELECT count(DISTINCT jogo_id)::int AS jogos, count(*)::int AS copias FROM posses WHERE usuario_id = $1', [dono.id]),
      db.query(
        `SELECT count(*)::int AS n FROM vinculos
         WHERE tipo = 'amizade' AND status = 'aceito' AND (solicitante_id = $1 OR destinatario_id = $1)`,
        [dono.id]
      ),
      db.query(
        `SELECT count(*)::int AS n FROM vinculos
         WHERE tipo = 'familiar' AND status = 'aceito' AND (solicitante_id = $1 OR destinatario_id = $1)`,
        [dono.id]
      ),
      db.query(VINCULO_COM_VISITANTE_SQL, [req.usuario.id, dono.id, 'amizade']),
      db.query(VINCULO_COM_VISITANTE_SQL, [req.usuario.id, dono.id, 'familiar']),
    ]);

    res.status(200).json({
      id: dono.id, // precisa vazar (não é sensível) — é o destinatario_id que POST /vinculos exige
      username: dono.username,
      bio: dono.bio,
      avatar_url: dono.avatar_url || null,
      contadores: { jogos: jogos.rows[0].jogos, copias: jogos.rows[0].copias, amigos: amigos.rows[0].n, familia: familia.rows[0].n },
      vinculo_amizade: vinculoAmizade.rows[0] || null,
      vinculo_familiar: vinculoFamiliar.rows[0] || null,
    });
  } catch (err) {
    console.error('Erro ao buscar perfil:', err);
    res.status(500).json({ error: 'Erro ao buscar o perfil.' });
  }
});

// Lista os vínculos aceitos (amigos e família) de um perfil público para o
// modal ao clicar nos contadores do cabeçalho (#32). Devolve apenas username
// e total_jogos (posses próprias de cada usuário, mesma métrica de
// contadores.jogos do cabeçalho), ordenados por username ASC.
app.get('/usuarios/:username/vinculos', autenticar, async (req, res) => {
  const { username } = req.params;
  try {
    const usuarioResult = await db.query('SELECT id FROM usuarios WHERE username = $1 AND is_admin = false', [username]);
    if (usuarioResult.rows.length === 0) {
      return res.status(404).json({ error: 'Usuário não encontrado.' });
    }
    const donoId = usuarioResult.rows[0].id;

    const result = await db.query(
      `SELECT
         v.tipo,
         u.username,
         u.avatar_url,
         (SELECT count(DISTINCT p.jogo_id)::int FROM posses p WHERE p.usuario_id = u.id) AS total_jogos
       FROM vinculos v
       JOIN usuarios u ON u.id = CASE
         WHEN v.solicitante_id = $1 THEN v.destinatario_id
         ELSE v.solicitante_id
       END
       WHERE v.status = 'aceito'
         AND u.is_admin = false
         AND (v.solicitante_id = $1 OR v.destinatario_id = $1)
       ORDER BY u.username ASC`,
      [donoId]
    );

    const amigos = [];
    const familia = [];
    for (const row of result.rows) {
      const item = { username: row.username, avatar_url: row.avatar_url || null, total_jogos: row.total_jogos };
      if (row.tipo === 'amizade') {
        amigos.push(item);
      } else if (row.tipo === 'familiar') {
        familia.push(item);
      }
    }

    res.status(200).json({ amigos, familia });
  } catch (err) {
    console.error('Erro ao buscar vínculos do perfil:', err);
    res.status(500).json({ error: 'Erro ao buscar os vínculos do perfil.' });
  }
});

// "Membros" cuja posse conta pra biblioteca efetiva do usuário no parâmetro
// $N: a própria pessoa, mais quem tem vínculo familiar aceito com ela
// (simétrico — não importa quem foi o solicitante do convite). Parametrizado
// por índice porque a consulta de ?em_comum precisa da mesma lógica duas
// vezes (dono do perfil e quem está pedindo), com placeholders diferentes.
const membrosEfetivaSql = (paramIndex) => `
  SELECT $${paramIndex}::int AS usuario_id
  UNION
  SELECT CASE WHEN v.solicitante_id = $${paramIndex} THEN v.destinatario_id ELSE v.solicitante_id END
  FROM vinculos v
  WHERE v.tipo = 'familiar' AND v.status = 'aceito' AND $${paramIndex} IN (v.solicitante_id, v.destinatario_id)
`;

// Colunas selecionadas de propósito: só jogo + plataforma (+ log público do
// dono do perfil na #5), nunca usuario_id nem posse_id — é o que garante que a
// origem (própria vs. familiar) não vaza pra quem está vendo o perfil de outra pessoa.
const COLUNAS_JOGO_SQL = `
  j.id AS jogo_id, j.titulo, j.lancamento, j.gameplay_minutos, j.metacritic, j.capa,
  pl.id AS plataforma_id, pl.nome AS plataforma_nome,
  l.status AS log_status,
  l.nota::float AS log_nota,
  l.progresso_minutos AS log_progresso_minutos,
  l.data_inicio AS log_data_inicio,
  l.data_termino AS log_data_termino,
  l.comentarios AS log_comentarios,
  ml.status AS meu_log_status,
  (SELECT array_agg(g.name) FROM generos g JOIN jogo_generos jg ON g.id = jg.genero_id WHERE jg.game_id = j.id) AS generos,
  (SELECT count(*)::int FROM logs_jogo lc WHERE lc.jogo_id = j.id AND lc.comentarios IS NOT NULL AND btrim(lc.comentarios) <> '') AS total_comentarios
`;

app.get('/usuarios/:username/biblioteca', autenticar, async (req, res) => {
  const { username } = req.params;
  const emComum = req.query.em_comum === 'true';
  try {
    const usuarioResult = await db.query('SELECT id FROM usuarios WHERE username = $1 AND is_admin = false', [username]);
    if (usuarioResult.rows.length === 0) {
      return res.status(404).json({ error: 'Usuário não encontrado.' });
    }
    const donoId = usuarioResult.rows[0].id;

    if (emComum) {
      const amizade = await db.query(
        `SELECT 1 FROM vinculos
         WHERE tipo = 'amizade' AND status = 'aceito'
           AND ((solicitante_id = $1 AND destinatario_id = $2) OR (solicitante_id = $2 AND destinatario_id = $1))`,
        [req.usuario.id, donoId]
      );
      if (amizade.rows.length === 0) {
        return res.status(403).json({ error: 'É preciso ser amigo pra ver os jogos em comum.' });
      }

      const result = await db.query(
        `WITH membros_dono AS (${membrosEfetivaSql(1)}),
              membros_eu AS (${membrosEfetivaSql(2)}),
              posses_dono AS (
                SELECT p.jogo_id, p.plataforma_id, pl.nome AS plataforma_nome, BOOL_OR(p.midia_fisica) AS midia_fisica
                FROM posses p
                JOIN membros_dono m ON m.usuario_id = p.usuario_id
                JOIN plataformas pl ON pl.id = p.plataforma_id
                GROUP BY p.jogo_id, p.plataforma_id, pl.nome
              ),
              biblioteca_eu AS (
                SELECT DISTINCT p.jogo_id
                FROM posses p
                JOIN membros_eu m ON m.usuario_id = p.usuario_id
              ),
              plataformas_por_jogo AS (
                SELECT
                  jogo_id,
                  jsonb_agg(jsonb_build_object(
                    'plataforma_id', plataforma_id,
                    'plataforma_nome', plataforma_nome,
                    'midia_fisica', midia_fisica
                  ) ORDER BY plataforma_nome ASC) AS plataformas,
                  BOOL_OR(midia_fisica) AS alguma_midia_fisica
                FROM posses_dono
                GROUP BY jogo_id
              ),
              itens_comum AS (
                SELECT DISTINCT ON (pd.jogo_id)
                  pd.jogo_id,
                  pd.plataforma_id,
                  pj.alguma_midia_fisica AS midia_fisica,
                  pj.plataformas
                FROM posses_dono pd
                JOIN biblioteca_eu be ON be.jogo_id = pd.jogo_id
                JOIN plataformas_por_jogo pj ON pj.jogo_id = pd.jogo_id
                ORDER BY pd.jogo_id, pd.plataforma_nome ASC
              )
         SELECT ${COLUNAS_JOGO_SQL}, ic.midia_fisica, ic.plataformas, false AS sem_posse
         FROM itens_comum ic
         JOIN jogos j ON j.id = ic.jogo_id
         JOIN plataformas pl ON pl.id = ic.plataforma_id
         LEFT JOIN logs_jogo l ON l.jogo_id = ic.jogo_id AND l.usuario_id = $1
         LEFT JOIN logs_jogo ml ON ml.jogo_id = ic.jogo_id AND ml.usuario_id = $2
         ORDER BY j.titulo ASC`,
        [donoId, req.usuario.id]
      );
      return res.status(200).json(result.rows);
    }

    const result = await db.query(
      `WITH membros AS (${membrosEfetivaSql(1)}),
            posses_dono AS (
              SELECT p.jogo_id, p.plataforma_id, pl.nome AS plataforma_nome, BOOL_OR(p.midia_fisica) AS midia_fisica
              FROM posses p
              JOIN membros m ON m.usuario_id = p.usuario_id
              JOIN plataformas pl ON pl.id = p.plataforma_id
              GROUP BY p.jogo_id, p.plataforma_id, pl.nome
            ),
            plataformas_por_jogo AS (
              SELECT
                jogo_id,
                jsonb_agg(jsonb_build_object(
                  'plataforma_id', plataforma_id,
                  'plataforma_nome', plataforma_nome,
                  'midia_fisica', midia_fisica
                ) ORDER BY plataforma_nome ASC) AS plataformas,
                BOOL_OR(midia_fisica) AS alguma_midia_fisica
              FROM posses_dono
              GROUP BY jogo_id
            ),
            itens_perfil AS (
              SELECT jogo_id, plataforma_id, midia_fisica, plataformas, false AS sem_posse
              FROM (
                SELECT DISTINCT ON (pd.jogo_id)
                  pd.jogo_id,
                  pd.plataforma_id,
                  pj.alguma_midia_fisica AS midia_fisica,
                  pj.plataformas
                FROM posses_dono pd
                JOIN plataformas_por_jogo pj ON pj.jogo_id = pd.jogo_id
                ORDER BY pd.jogo_id, pd.plataforma_nome ASC
              ) posses_consolidadas
              UNION ALL
              SELECT l_only.jogo_id, l_only.plataforma_id, false AS midia_fisica, '[]'::jsonb AS plataformas, true AS sem_posse
              FROM logs_jogo l_only
              WHERE l_only.usuario_id = $1
                AND l_only.jogo_id NOT IN (SELECT jogo_id FROM posses_dono)
            )
       SELECT ${COLUNAS_JOGO_SQL}, ip.midia_fisica, ip.plataformas, ip.sem_posse
       FROM itens_perfil ip
       JOIN jogos j ON j.id = ip.jogo_id
       LEFT JOIN plataformas pl ON pl.id = ip.plataforma_id
       LEFT JOIN logs_jogo l ON l.jogo_id = ip.jogo_id AND l.usuario_id = $1
       LEFT JOIN logs_jogo ml ON ml.jogo_id = ip.jogo_id AND ml.usuario_id = $2
       ORDER BY j.titulo ASC`,
      [donoId, req.usuario.id]
    );
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Erro ao buscar biblioteca do perfil:', err);
    res.status(500).json({ error: 'Erro ao buscar a biblioteca.' });
  }
});

// Vincula (ou atualiza) a conta externa do usuário numa plataforma. Upsert:
// vincular de novo com um id diferente corrige, sem precisar de endpoint de
// editar separado. Para Steam, aceita SteamID64, URL /profiles/... ou /id/...
// (resolvida via ISteamUser/ResolveVanityURL) e grava sempre o SteamID64.
app.post('/contas-plataforma', autenticar, async (req, res) => {
  const { plataforma_id, identificador_externo } = req.body || {};
  if (!plataforma_id || typeof identificador_externo !== 'string' || !identificador_externo.trim()) {
    return res.status(400).json({ error: 'plataforma_id e identificador_externo são obrigatórios.' });
  }
  try {
    const platRes = await db.query('SELECT id, nome FROM plataformas WHERE id = $1', [plataforma_id]);
    const plataforma = platRes.rows[0];
    if (!plataforma) {
      return res.status(400).json({ error: 'Plataforma inexistente.' });
    }

    let identificadorFinal = identificador_externo.trim();
    if (plataforma.nome === 'Steam') {
      try {
        identificadorFinal = await resolverSteamId64(identificadorFinal, {
          steamApiKey: process.env.STEAM_API_KEY,
        });
      } catch (steamErr) {
        if (steamErr && steamErr.status) {
          return res.status(steamErr.status).json({ error: steamErr.message });
        }
        throw steamErr;
      }
    }

    const result = await db.query(
      `INSERT INTO contas_plataforma (usuario_id, plataforma_id, identificador_externo)
       VALUES ($1, $2, $3)
       ON CONFLICT (usuario_id, plataforma_id) DO UPDATE SET identificador_externo = EXCLUDED.identificador_externo
       RETURNING *`,
      [req.usuario.id, plataforma_id, identificadorFinal]
    );
    res.status(200).json(result.rows[0]);
  } catch (err) {
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Plataforma inexistente.' });
    }
    console.error('Erro ao vincular conta de plataforma:', err);
    res.status(500).json({ error: 'Erro ao vincular a conta.' });
  }
});

// Só uma importação em andamento por usuário — a rotina limpa e repopula
// importacoes_pendentes, não é seguro duas chamadas concorrentes fazendo isso
// ao mesmo tempo (dois cliques, duas abas). Trava em memória (não em
// transação de banco) de propósito: a chamada pra Steam é externa e pode
// demorar, e segurar uma transação aberta por todo esse tempo prenderia uma
// conexão do pool sem necessidade. Suficiente pra este app (processo único,
// sem clustering).
const importacoesEmAndamento = new Set();

// Importa a biblioteca da Steam fazendo match automático contra o catálogo
// global (jogos) para usuários comuns:
// 1) Se o usuário já tem posse na Steam com aquele appid -> conta em ja_possuidos.
// 2) Se há match seguro no catálogo (appid inequívoco em posses/curadoria ou
//    título normalizado Nível 1 com candidato único):
//    - Se o usuário já tem posse manual desse jogo na Steam (identificador_externo
//      NULL), apenas preenche o appid e conta em ja_possuidos.
//    - Caso contrário, cria a posse automaticamente e retorna em jogos_adicionados.
// 3) Sem match ou em caso de ambiguidade (ex.: remakes) -> vai para importacoes_pendentes.
// Nunca cria entradas novas em jogos (catálogo global segue sob confirmação humana).
// Para contas is_admin = true, continua em modo curadoria (pula catalogados e não cria posses).
app.post('/contas-plataforma/steam/importar', autenticar, async (req, res) => {
  const steamApiKey = process.env.STEAM_API_KEY;
  if (!steamApiKey) {
    return res.status(500).json({ error: 'Importador da Steam não configurado (falta STEAM_API_KEY).' });
  }
  if (importacoesEmAndamento.has(req.usuario.id)) {
    return res.status(409).json({ error: 'Já existe uma importação em andamento pra essa conta. Aguarde terminar.' });
  }
  importacoesEmAndamento.add(req.usuario.id);
  try {
    const contaResult = await db.query(
      `SELECT ca.identificador_externo, ca.plataforma_id
       FROM contas_plataforma ca
       JOIN plataformas p ON p.id = ca.plataforma_id
       WHERE ca.usuario_id = $1 AND p.nome = 'Steam'`,
      [req.usuario.id]
    );
    const conta = contaResult.rows[0];
    if (!conta) {
      return res.status(400).json({ error: 'Vincule sua conta Steam antes de importar.' });
    }

    const url = `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${steamApiKey}&steamid=${conta.identificador_externo}&format=json&include_appinfo=1`;
    const steamRes = await fetch(url);
    if (!steamRes || !steamRes.ok) {
      return res.status(502).json({ error: 'A API da Steam respondeu com erro ao consultar os jogos. Tente novamente.' });
    }
    const steamData = await steamRes.json();
    const jogosSteam = steamData && steamData.response && steamData.response.games;
    if (!jogosSteam) {
      return res.status(422).json({ error: 'Não foi possível ler a biblioteca da Steam. Confira se o perfil e os "detalhes do jogo" estão públicos nas configurações de privacidade da Steam.' });
    }

    const ehAdmin = await verificarIsAdmin(req.usuario.id);

    const consultasLeitura = [
      db.query('SELECT id, titulo FROM jogos'),
      db.query(
        `SELECT DISTINCT identificador_externo, jogo_id
         FROM posses
         WHERE plataforma_id = $1 AND identificador_externo IS NOT NULL
         UNION
         SELECT DISTINCT identificador_externo, jogo_id
         FROM importacoes_pendentes
         WHERE plataforma_id = $1 AND jogo_id IS NOT NULL AND identificador_externo IS NOT NULL`,
        [conta.plataforma_id]
      ),
    ];
    if (!ehAdmin) {
      consultasLeitura.push(
        db.query(
          `SELECT id, jogo_id, identificador_externo
           FROM posses
           WHERE usuario_id = $1 AND plataforma_id = $2`,
          [req.usuario.id, conta.plataforma_id]
        )
      );
    }

    const [jogosCatalogoRes, vinculosAppIdRes, possesUsuarioRes] = await Promise.all(consultasLeitura);

    const indice = construirIndiceCatalogoSteam({
      jogos: jogosCatalogoRes.rows,
      vinculosAppId: vinculosAppIdRes.rows,
    });

    const classificacao = classificarJogosSteam({
      jogosSteam,
      indice,
      ehAdmin,
      possesUsuarioNaSteam: possesUsuarioRes ? possesUsuarioRes.rows : [],
    });

    const appIdsPendentes = classificacao.pendentesParaInserir.map((p) => p.appid);
    const titulosPendentes = classificacao.pendentesParaInserir.map((p) => p.titulo);
    let capasPendentes = [];
    if (appIdsPendentes.length > 0) {
      // Consulta IStoreBrowseService em lote apenas para os jogos pendentes —
      // resolve library_capsule vertical (incluindo hashes da CDN) e aplica
      // fallback pra library_600x900.jpg se algum item não vier ou a API oscilar.
      const capasResolvidas = await resolverCapasSteamEmLote(appIdsPendentes);
      capasPendentes = appIdsPendentes.map(
        (appid) => capasResolvidas.get(appid) || steamLibraryCoverFallbackUrl(appid)
      );
    }

    let jaPossuidos = classificacao.jaPossuidos;
    let novosPendentes = 0;
    let jogosAdicionados = [];

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      // Limpa apenas os pendentes da plataforma sincronizada — preserva eventuais
      // pendências não revisadas de outras lojas (ex.: EPIC). Para admin, preserva
      // registros já resolvidos (jogo_id IS NOT NULL) para lembrar appids entre contas.
      if (ehAdmin) {
        await client.query(
          'DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND plataforma_id = $2 AND jogo_id IS NULL',
          [req.usuario.id, conta.plataforma_id]
        );
      } else {
        await client.query(
          'DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND plataforma_id = $2',
          [req.usuario.id, conta.plataforma_id]
        );
      }

      if (!ehAdmin && classificacao.possesParaVincularAppId.length > 0) {
        const posseIds = classificacao.possesParaVincularAppId.map((p) => p.posseId);
        const appIdsVincular = classificacao.possesParaVincularAppId.map((p) => p.appid);
        await client.query(
          `UPDATE posses AS p
           SET identificador_externo = u.identificador_externo
           FROM UNNEST($2::int[], $3::varchar[]) AS u(posse_id, identificador_externo)
           WHERE p.id = u.posse_id
             AND p.usuario_id = $1
             AND p.identificador_externo IS NULL`,
          [req.usuario.id, posseIds, appIdsVincular]
        );
      }

      if (!ehAdmin && classificacao.possesParaCriar.length > 0) {
        const jogoIdsCriar = classificacao.possesParaCriar.map((p) => p.jogoId);
        const appIdsCriar = classificacao.possesParaCriar.map((p) => p.appid);
        const insertPossesRes = await client.query(
          `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo)
           SELECT $1, u.jogo_id, $2, u.identificador_externo
           FROM UNNEST($3::int[], $4::varchar[]) AS u(jogo_id, identificador_externo)
           ON CONFLICT (usuario_id, jogo_id, plataforma_id) DO NOTHING
           RETURNING jogo_id`,
          [req.usuario.id, conta.plataforma_id, jogoIdsCriar, appIdsCriar]
        );
        const inseridosSet = new Set(insertPossesRes.rows.map((r) => Number(r.jogo_id)));
        const conflitosConcorrentes = classificacao.possesParaCriar.length - inseridosSet.size;
        if (conflitosConcorrentes > 0) {
          jaPossuidos += conflitosConcorrentes;
        }
        jogosAdicionados = classificacao.possesParaCriar
          .filter((p) => inseridosSet.has(p.jogoId))
          .map((p) => ({ id: p.jogoId, titulo: p.titulo }))
          .sort((a, b) => a.titulo.localeCompare(b.titulo, 'pt-BR', { sensitivity: 'base' }));
      }

      if (appIdsPendentes.length > 0) {
        const insertResult = await client.query(
          `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo, capa)
           SELECT $1, $2, u.identificador_externo, u.titulo, u.capa
           FROM UNNEST($3::varchar[], $4::varchar[], $5::text[]) AS u(identificador_externo, titulo, capa)
           ON CONFLICT (usuario_id, plataforma_id, titulo) DO NOTHING`,
          [req.usuario.id, conta.plataforma_id, appIdsPendentes, titulosPendentes, capasPendentes]
        );
        novosPendentes = insertResult.rowCount;
      }

      await client.query(
        'UPDATE contas_plataforma SET ultima_sincronizacao = now() WHERE usuario_id = $1 AND plataforma_id = $2',
        [req.usuario.id, conta.plataforma_id]
      );

      const totalPendRes = await client.query(
        'SELECT count(*)::int AS total FROM importacoes_pendentes WHERE usuario_id = $1 AND jogo_id IS NULL',
        [req.usuario.id]
      );
      const totalPendentesUsuario = totalPendRes.rows[0].total;

      await client.query('COMMIT');
      res.locals.totalPendentesUsuario = totalPendentesUsuario;
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    res.status(200).json({
      total_steam: jogosSteam.length,
      ja_possuidos: jaPossuidos,
      ...(ehAdmin ? { ja_no_catalogo: classificacao.jaNoCatalogo } : {}),
      adicionados_automaticamente: jogosAdicionados.length,
      novos_pendentes: novosPendentes,
      total_pendentes: res.locals.totalPendentesUsuario ?? novosPendentes,
      jogos_adicionados: jogosAdicionados,
    });
  } catch (err) {
    console.error('Erro ao importar da Steam:', err);
    res.status(500).json({ error: 'Erro ao importar da Steam.' });
  } finally {
    importacoesEmAndamento.delete(req.usuario.id);
  }
});

// Importa a biblioteca da Epic Games Store via authorizationCode descartável (Issue #4):
// - Nunca persiste access_token ou refresh_token no banco e encerra a sessão OAuth ao final.
// - Filtra apenas jogos base (ignorando DLCs/add-ons, extras digitais, Unreal Engine e builds privados).
// - Para usuários comuns, protege contra troca acidental de conta Epic aberta no navegador
//   (409 CONTA_EPIC_DIFERENTE se o account_id divergir sem confirmar_troca_conta: true).
// - Faz match automático conservador (catalogItemId inequívoco -> título normalizado Nível 1 único),
//   preenchendo identificador_externo e data_aquisicao (apenas quando NULL) nas posses legadas/manuais.
app.post('/contas-plataforma/epic/importar', autenticar, async (req, res) => {
  if (process.env.EPIC_IMPORT_ENABLED === 'false') {
    return res.status(503).json({ error: 'Importador da Epic Games está desativado neste servidor.' });
  }

  const body = req.body || {};
  const entradaCodigo = typeof body.codigo === 'string' ? body.codigo : body.authorization_code;
  const confirmarTrocaConta = body.confirmar_troca_conta === true;

  const validacaoCodigo = extrairAuthorizationCodeEpic(entradaCodigo);
  if (!validacaoCodigo.ok) {
    return res.status(400).json({ error: validacaoCodigo.motivo });
  }

  if (importacoesEmAndamento.has(req.usuario.id)) {
    return res.status(409).json({ error: 'Já existe uma importação em andamento pra essa conta. Aguarde terminar.' });
  }
  importacoesEmAndamento.add(req.usuario.id);

  let sessaoEpic = null;
  try {
    const platRes = await db.query(
      `SELECT id, nome
       FROM plataformas
       WHERE LOWER(nome) = 'epic'
       ORDER BY (nome = 'EPIC') DESC, id ASC
       LIMIT 1`
    );
    const plataformaEpic = platRes.rows[0];
    if (!plataformaEpic) {
      return res.status(500).json({ error: 'Plataforma EPIC não encontrada no banco de dados.' });
    }

    const [ehAdmin, contaExistenteRes] = await Promise.all([
      verificarIsAdmin(req.usuario.id),
      db.query(
        'SELECT identificador_externo, nome_exibicao, ultima_sincronizacao FROM contas_plataforma WHERE usuario_id = $1 AND plataforma_id = $2',
        [req.usuario.id, plataformaEpic.id]
      ),
    ]);
    const contaExistente = contaExistenteRes.rows[0] || null;

    sessaoEpic = await autenticarCodigoEpic(validacaoCodigo.codigo);

    if (
      !ehAdmin &&
      contaExistente &&
      contaExistente.identificador_externo &&
      contaExistente.identificador_externo !== sessaoEpic.accountId &&
      !confirmarTrocaConta
    ) {
      const labelAnterior = contaExistente.nome_exibicao || contaExistente.identificador_externo;
      const labelNova = sessaoEpic.displayName || sessaoEpic.accountId;
      return res.status(409).json({
        error: `O código informado pertence à conta Epic "${labelNova}", diferente da conta vinculada anteriormente ("${labelAnterior}").`,
        codigo_erro: 'CONTA_EPIC_DIFERENTE',
        conta_vinculada: {
          identificador_externo: contaExistente.identificador_externo,
          nome_exibicao: contaExistente.nome_exibicao || null,
        },
        conta_detectada: {
          identificador_externo: sessaoEpic.accountId,
          nome_exibicao: sessaoEpic.displayName || null,
        },
      });
    }

    const bibliotecaEpic = await consultarBibliotecaEpic(sessaoEpic);

    const consultasLeitura = [
      db.query('SELECT id, titulo, capa FROM jogos'),
      db.query(
        `SELECT DISTINCT identificador_externo, jogo_id
         FROM posses
         WHERE plataforma_id = $1 AND identificador_externo IS NOT NULL
         UNION
         SELECT DISTINCT identificador_externo, jogo_id
         FROM importacoes_pendentes
         WHERE plataforma_id = $1 AND jogo_id IS NOT NULL AND identificador_externo IS NOT NULL`,
        [plataformaEpic.id]
      ),
    ];
    if (!ehAdmin) {
      consultasLeitura.push(
        db.query(
          `SELECT id, jogo_id, identificador_externo, data_aquisicao
           FROM posses
           WHERE usuario_id = $1 AND plataforma_id = $2`,
          [req.usuario.id, plataformaEpic.id]
        )
      );
    }

    const [jogosCatalogoRes, vinculosIdRes, possesUsuarioRes] = await Promise.all(consultasLeitura);

    const capaAtualPorJogoId = new Map(
      jogosCatalogoRes.rows.map((r) => [Number(r.id), r.capa])
    );

    const indice = construirIndiceCatalogoEpic({
      jogos: jogosCatalogoRes.rows,
      vinculosAppId: vinculosIdRes.rows,
    });

    const classificacao = classificarJogosEpic({
      jogosEpic: bibliotecaEpic.jogosEpic,
      indice,
      capaAtualPorJogoId,
      ehAdmin,
      possesUsuarioNaEpic: possesUsuarioRes ? possesUsuarioRes.rows : [],
    });

    let jaPossuidos = classificacao.jaPossuidos;
    let novosPendentes = 0;
    let jogosAdicionados = [];

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      if (ehAdmin) {
        await client.query(
          'DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND plataforma_id = $2 AND jogo_id IS NULL',
          [req.usuario.id, plataformaEpic.id]
        );
      } else {
        await client.query(
          'DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND plataforma_id = $2',
          [req.usuario.id, plataformaEpic.id]
        );
      }

      if (classificacao.capasCatalogoParaAtualizar && classificacao.capasCatalogoParaAtualizar.length > 0) {
        const idsJogosCapa = classificacao.capasCatalogoParaAtualizar.map((c) => c.jogoId);
        const urlsCapasNovas = classificacao.capasCatalogoParaAtualizar.map((c) => c.capa);
        await client.query(
          `UPDATE jogos AS j
           SET capa = u.capa
           FROM UNNEST($1::int[], $2::text[]) AS u(jogo_id, capa)
           WHERE j.id = u.jogo_id`,
          [idsJogosCapa, urlsCapasNovas]
        );
      }

      if (!ehAdmin && classificacao.possesParaAtualizar.length > 0) {
        const posseIds = classificacao.possesParaAtualizar.map((p) => p.posseId);
        const idsExt = classificacao.possesParaAtualizar.map((p) => p.identificadorExterno);
        const datasAq = classificacao.possesParaAtualizar.map((p) => p.dataAquisicao);
        await client.query(
          `UPDATE posses AS p
           SET identificador_externo = COALESCE(p.identificador_externo, u.identificador_externo),
               data_aquisicao = COALESCE(p.data_aquisicao, u.data_aquisicao)
           FROM UNNEST($2::int[], $3::varchar[], $4::date[]) AS u(posse_id, identificador_externo, data_aquisicao)
           WHERE p.id = u.posse_id
             AND p.usuario_id = $1`,
          [req.usuario.id, posseIds, idsExt, datasAq]
        );
      }

      if (!ehAdmin && classificacao.possesParaCriar.length > 0) {
        const jogoIdsCriar = classificacao.possesParaCriar.map((p) => p.jogoId);
        const idsExtCriar = classificacao.possesParaCriar.map((p) => p.identificadorExterno);
        const datasCriar = classificacao.possesParaCriar.map((p) => p.dataAquisicao);
        const insertPossesRes = await client.query(
          `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo, data_aquisicao)
           SELECT $1, u.jogo_id, $2, u.identificador_externo, u.data_aquisicao
           FROM UNNEST($3::int[], $4::varchar[], $5::date[]) AS u(jogo_id, identificador_externo, data_aquisicao)
           ON CONFLICT (usuario_id, jogo_id, plataforma_id) DO NOTHING
           RETURNING jogo_id`,
          [req.usuario.id, plataformaEpic.id, jogoIdsCriar, idsExtCriar, datasCriar]
        );
        const inseridosSet = new Set(insertPossesRes.rows.map((r) => Number(r.jogo_id)));
        const conflitosConcorrentes = classificacao.possesParaCriar.length - inseridosSet.size;
        if (conflitosConcorrentes > 0) {
          jaPossuidos += conflitosConcorrentes;
        }
        jogosAdicionados = classificacao.possesParaCriar
          .filter((p) => inseridosSet.has(p.jogoId))
          .map((p) => ({ id: p.jogoId, titulo: p.titulo }))
          .sort((a, b) => a.titulo.localeCompare(b.titulo, 'pt-BR', { sensitivity: 'base' }));
      }

      if (classificacao.pendentesParaInserir.length > 0) {
        const idsPendentes = classificacao.pendentesParaInserir.map((p) => p.identificadorExterno);
        const titulosPendentes = classificacao.pendentesParaInserir.map((p) => p.titulo);
        const capasPendentes = classificacao.pendentesParaInserir.map((p) => p.capa);
        const datasPendentes = classificacao.pendentesParaInserir.map((p) => p.dataAquisicao);
        const insertPendRes = await client.query(
          `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo, capa, data_aquisicao)
           SELECT $1, $2, u.identificador_externo, u.titulo, u.capa, u.data_aquisicao
           FROM UNNEST($3::varchar[], $4::varchar[], $5::text[], $6::date[]) AS u(identificador_externo, titulo, capa, data_aquisicao)
           ON CONFLICT (usuario_id, plataforma_id, titulo) DO NOTHING`,
          [req.usuario.id, plataformaEpic.id, idsPendentes, titulosPendentes, capasPendentes, datasPendentes]
        );
        novosPendentes = insertPendRes.rowCount;
      }

      await client.query(
        `INSERT INTO contas_plataforma (usuario_id, plataforma_id, identificador_externo, nome_exibicao, ultima_sincronizacao)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (usuario_id, plataforma_id)
         DO UPDATE SET
           identificador_externo = EXCLUDED.identificador_externo,
           nome_exibicao = COALESCE(EXCLUDED.nome_exibicao, contas_plataforma.nome_exibicao),
           ultima_sincronizacao = now()`,
        [req.usuario.id, plataformaEpic.id, sessaoEpic.accountId, sessaoEpic.displayName || null]
      );

      const totalPendRes = await client.query(
        'SELECT count(*)::int AS total FROM importacoes_pendentes WHERE usuario_id = $1 AND jogo_id IS NULL',
        [req.usuario.id]
      );
      const totalPendentesUsuario = totalPendRes.rows[0].total;

      await client.query('COMMIT');
      res.locals.totalPendentesUsuario = totalPendentesUsuario;
    } catch (txErr) {
      await client.query('ROLLBACK');
      throw txErr;
    } finally {
      client.release();
    }

    const capasAtualizadas = classificacao.capasCatalogoParaAtualizar
      ? classificacao.capasCatalogoParaAtualizar.length
      : 0;

    res.status(200).json({
      total_epic: bibliotecaEpic.jogosEpic.length,
      itens_ignorados: bibliotecaEpic.itensIgnorados,
      ja_possuidos: jaPossuidos,
      datas_preenchidas: classificacao.datasPreenchidas,
      capas_atualizadas: capasAtualizadas,
      ...(ehAdmin ? { ja_no_catalogo: classificacao.jaNoCatalogo } : {}),
      adicionados_automaticamente: jogosAdicionados.length,
      novos_pendentes: novosPendentes,
      total_pendentes: res.locals.totalPendentesUsuario ?? novosPendentes,
      jogos_adicionados: jogosAdicionados,
      conta: {
        identificador_externo: sessaoEpic.accountId,
        nome_exibicao: sessaoEpic.displayName || null,
      },
    });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error('Erro ao importar da Epic Games:', err);
    res.status(500).json({ error: 'Erro ao importar da Epic Games.' });
  } finally {
    if (sessaoEpic && sessaoEpic.accessToken) {
      await encerrarSessaoEpic(sessaoEpic.accessToken, { tokenType: sessaoEpic.tokenType });
      sessaoEpic = null;
    }
    importacoesEmAndamento.delete(req.usuario.id);
  }
});

app.get('/importacoes-pendentes', autenticar, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT ip.*, p.nome AS plataforma_nome
       FROM importacoes_pendentes ip
       JOIN plataformas p ON p.id = ip.plataforma_id
       WHERE ip.usuario_id = $1 AND ip.jogo_id IS NULL
       ORDER BY ip.titulo ASC`,
      [req.usuario.id]
    );
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Erro ao procurar importações pendentes:', err);
    res.status(500).json({ error: 'Erro ao procurar as importações pendentes.' });
  }
});

// Fase 4d: resolve uma importação pendente contra um jogo_id — existente
// (escolhido numa busca) ou recém-criado via POST /jogos. Grava o vínculo no
// pendente e cria a posse na mesma transação, copiando identificador_externo
// e plataforma_id (que a importação já sabia, não precisa perguntar de novo).
app.patch('/importacoes-pendentes/:id', autenticar, async (req, res) => {
  const { id } = req.params;
  const { jogo_id } = req.body || {};
  if (!jogo_id) {
    return res.status(400).json({ error: 'jogo_id é obrigatório.' });
  }
  const client = await db.getClient();
  try {
    await client.query('BEGIN');
    const pendenteResult = await client.query(
      `SELECT ip.*, p.nome AS plataforma_nome
       FROM importacoes_pendentes ip
       JOIN plataformas p ON p.id = ip.plataforma_id
       WHERE ip.id = $1 AND ip.usuario_id = $2
       FOR UPDATE OF ip`,
      [id, req.usuario.id]
    );
    const pendente = pendenteResult.rows[0];
    if (!pendente) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Importação pendente não encontrada.' });
    }
    if (pendente.jogo_id) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Essa importação já foi resolvida.' });
    }

    const ehAdmin = await verificarIsAdmin(req.usuario.id);

    // Auto-cura segura de capa ao vincular manualmente um pendente da EPIC com capa vertical confirmada
    if (
      pendente.plataforma_nome &&
      pendente.plataforma_nome.toLowerCase() === 'epic' &&
      pendente.capa &&
      ehUrlCapaVerticalEpicConfirmada(pendente.capa)
    ) {
      const jogoAlvoRes = await client.query('SELECT id, capa FROM jogos WHERE id = $1 FOR UPDATE', [jogo_id]);
      const jogoAlvo = jogoAlvoRes.rows[0];
      if (jogoAlvo && deveSubstituirCapaPorVerticalEpic(jogoAlvo.capa, pendente.capa)) {
        await client.query('UPDATE jogos SET capa = $1 WHERE id = $2', [pendente.capa, jogo_id]);
      }
    }

    await client.query('UPDATE importacoes_pendentes SET jogo_id = $1, resolvido_em = now() WHERE id = $2', [jogo_id, id]);

    if (ehAdmin) {
      await client.query('COMMIT');
      return res.status(200).json({ id: pendente.id, jogo_id, modo_catalogo: true });
    }

    // Se o usuário já tinha posse manual/legada nessa plataforma sem identificador_externo
    // (ex.: ~461 posses legadas da EPIC com título divergente na loja), vincula o ID externo
    // e completa data_aquisicao (apenas se vazia) em vez de falhar com 409.
    const posseExistenteRes = await client.query(
      `SELECT id, identificador_externo
       FROM posses
       WHERE usuario_id = $1 AND jogo_id = $2 AND plataforma_id = $3
       FOR UPDATE`,
      [req.usuario.id, jogo_id, pendente.plataforma_id]
    );
    const posseExistente = posseExistenteRes.rows[0];
    if (posseExistente) {
      if (posseExistente.identificador_externo) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Você já tem esse jogo cadastrado nessa plataforma.' });
      }
      const updatePosseRes = await client.query(
        `UPDATE posses
         SET identificador_externo = $1,
             data_aquisicao = COALESCE(data_aquisicao, $2)
         WHERE id = $3
         RETURNING *`,
        [pendente.identificador_externo, pendente.data_aquisicao || null, posseExistente.id]
      );
      await client.query('COMMIT');
      return res.status(200).json(updatePosseRes.rows[0]);
    }

    const posseResult = await client.query(
      `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo, data_aquisicao)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [req.usuario.id, jogo_id, pendente.plataforma_id, pendente.identificador_externo, pendente.data_aquisicao || null]
    );
    await client.query('COMMIT');
    res.status(200).json(posseResult.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Você já tem esse jogo cadastrado nessa plataforma.' });
    }
    if (err.code === '23503') {
      return res.status(400).json({ error: 'Jogo inexistente.' });
    }
    console.error('Erro ao resolver importação pendente:', err);
    res.status(500).json({ error: 'Erro ao resolver a importação.' });
  } finally {
    client.release();
  }
});

// Descarta um pendente sem resolver (a pessoa não quer catalogar aquele item).
// Não afeta a idempotência da próxima sincronização: se o item ainda não tem
// posse, uma sincronização futura o recria como pendente de novo — descartar
// não é "nunca mais importar", é só "tirar da fila por ora".
app.delete('/importacoes-pendentes/:id', autenticar, async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.query('DELETE FROM importacoes_pendentes WHERE id = $1 AND usuario_id = $2', [id, req.usuario.id]);
    if (result.rowCount > 0) {
      return res.status(204).send();
    }
    return res.status(404).json({ error: 'Importação pendente não encontrada.' });
  } catch (err) {
    console.error('Erro ao descartar importação pendente:', err);
    res.status(500).json({ error: 'Erro ao descartar a importação.' });
  }
});

// Limpa a staging de pendentes do usuário (todos ou filtrados por ?plataforma_id=).
// Para admin, preserva registros já resolvidos (jogo_id IS NOT NULL) para lembrar
// vínculos externos entre contas diferentes.
app.delete('/importacoes-pendentes', autenticar, async (req, res) => {
  const rawPlatId = req.query.plataforma_id;
  let platIdFiltro = null;
  if (rawPlatId !== undefined && rawPlatId !== '') {
    const parsed = Number.parseInt(rawPlatId, 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      return res.status(400).json({ error: 'plataforma_id inválido.' });
    }
    platIdFiltro = parsed;
  }

  try {
    const ehAdmin = await verificarIsAdmin(req.usuario.id);
    if (platIdFiltro !== null) {
      if (ehAdmin) {
        await db.query(
          'DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND plataforma_id = $2 AND jogo_id IS NULL',
          [req.usuario.id, platIdFiltro]
        );
      } else {
        await db.query(
          'DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND plataforma_id = $2',
          [req.usuario.id, platIdFiltro]
        );
      }
    } else if (ehAdmin) {
      await db.query('DELETE FROM importacoes_pendentes WHERE usuario_id = $1 AND jogo_id IS NULL', [req.usuario.id]);
    } else {
      await db.query('DELETE FROM importacoes_pendentes WHERE usuario_id = $1', [req.usuario.id]);
    }
    res.status(204).send();
  } catch (err) {
    console.error('Erro ao limpar importações pendentes:', err);
    res.status(500).json({ error: 'Erro ao limpar as importações pendentes.' });
  }
});

// Handler de erro genérico — sem isso, exceções não tratadas por uma rota (ex: payload
// maior que o limite do body-parser) caem na página de erro padrão do Express, que
// devolve stack trace e caminho de arquivo em HTML. Precisa dos 4 parâmetros (err, req,
// res, next) pra o Express reconhecer como error handler, mesmo sem usar "next".
app.use((err, req, res, next) => {
  console.error('Erro não tratado:', err);
  res.status(err.status || 500).json({ error: 'Erro interno do servidor.' });
});

// Guardado atrás de require.main pra o módulo ser importável em teste sem
// subir um servidor de verdade (o teste sobe o próprio listener, se precisar).
if (require.main === module) {
  app.listen(port, () => {
    console.log(`Servidor executando na porta ${port}`);
  });
}

module.exports = app;
