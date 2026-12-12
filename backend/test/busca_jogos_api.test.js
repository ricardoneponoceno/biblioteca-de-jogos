// Testes de integração de GET /jogos: busca tolerante (Níveis 1+2 e fallback Nível 3),
// ordenação por relevância vs ordem explícita, limite e sugestão por appid Steam conhecido.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, authedFetch } = require('../test-support/testapp');

let app;

before(async () => {
  app = await startTestApp();
});

after(async () => {
  if (app) await app.close();
});

const get = (path, opts) => authedFetch(app.baseUrl, path, { method: 'GET', ...opts });

test('GET /jogos encontra títulos com símbolos, pontuação, ano e numerais romanos e ordena por relevância', async () => {
  const inserir = async (titulo, lancamento) => {
    const r = await app.pool.query(
      `INSERT INTO jogos (titulo, plataforma, lancamento) VALUES ($1, 'Steam', $2) RETURNING id`,
      [titulo, lancamento]
    );
    return r.rows[0].id;
  };

  const amerzone1999 = await inserir("Amerzone - The Explorer's Legacy", '1999-03-18');
  const amerzone2025 = await inserir("Amerzone: The Explorer's Legacy", '2025-04-24');
  const arkFittest = await inserir('ARK - Survival of the Fittest', '2016-03-15');
  const doomBundle = await inserir('DOOM + DOOM 2', '2024-08-08');
  const ff7 = await inserir('Final Fantasy VII', '1997-01-31');
  const ff7Remake = await inserir('Final Fantasy VII Remake', '2020-04-10');
  const titanfall2 = await inserir('Titanfall 2', '2016-10-28');

  // 1. Amerzone com apóstrofo curvo, dois pontos e (1999)
  const r1 = await (await get(`/jogos?titulo=${encodeURIComponent('Amerzone: The Explorer’s Legacy (1999)')}`)).json();
  assert.deepEqual(r1.filteredGames.map((g) => g.id), [amerzone1999, amerzone2025]);
  assert.equal(r1.buscaMeta.fallback_aproximado, false);

  // 2. ARK com dois pontos vs hífen
  const r2 = await (await get(`/jogos?titulo=${encodeURIComponent('ARK: Survival Of The Fittest')}`)).json();
  assert.deepEqual(r2.filteredGames.map((g) => g.id), [arkFittest]);

  // 3. DOOM + DOOM II vs DOOM + DOOM 2
  const r3 = await (await get(`/jogos?titulo=${encodeURIComponent('DOOM + DOOM II')}`)).json();
  assert.deepEqual(r3.filteredGames.map((g) => g.id), [doomBundle]);

  // 4. FINAL FANTASY VII (2013) — Final Fantasy VII em #1, Remake em #2
  const r4 = await (await get(`/jogos?titulo=${encodeURIComponent('FINAL FANTASY VII (2013)')}`)).json();
  assert.deepEqual(r4.filteredGames.map((g) => g.id), [ff7, ff7Remake]);

  // Respeita ordem=recentes quando explicitamente informada (Remake inserido depois)
  const r4Recentes = await (await get(`/jogos?titulo=${encodeURIComponent('FINAL FANTASY VII (2013)')}&ordem=recentes`)).json();
  assert.deepEqual(r4Recentes.filteredGames.map((g) => g.id), [ff7Remake, ff7]);

  // 5. Titanfall® 2 vs Titanfall 2
  const r5 = await (await get(`/jogos?titulo=${encodeURIComponent('Titanfall® 2')}`)).json();
  assert.deepEqual(r5.filteredGames.map((g) => g.id), [titanfall2]);
});

test('GET /jogos aciona fallback aproximado apenas com aproximado=1 e respeita limit', async () => {
  // Typo sem aproximado=1 (modo Catálogo): vazio
  const semAprox = await (await get(`/jogos?titulo=${encodeURIComponent('Titenfall 2')}`)).json();
  assert.equal(semAprox.filteredGames.length, 0);
  assert.equal(semAprox.buscaMeta.fallback_aproximado, false);

  // Typo com aproximado=1 (modais): encontra Titanfall 2 com flag fallback_aproximado
  const comAprox = await (await get(`/jogos?titulo=${encodeURIComponent('Titenfall 2')}&aproximado=1&limit=20`)).json();
  assert.equal(comAprox.filteredGames.length, 1);
  assert.equal(comAprox.filteredGames[0].titulo, 'Titanfall 2');
  assert.equal(comAprox.buscaMeta.fallback_aproximado, true);

  // limit=1 limita a resposta mantendo o mais relevante no topo
  const limitado = await (await get(`/jogos?titulo=${encodeURIComponent('Final Fantasy VII')}&limit=1`)).json();
  assert.equal(limitado.filteredGames.length, 1);
  assert.equal(limitado.filteredGames[0].titulo, 'Final Fantasy VII');
});

test('GET /jogos destaca vínculo Steam conhecido via posses ou importacoes_pendentes apenas quando autenticado', async () => {
  const donoAnterior = await app.criarUsuario('dono_steam_anterior');
  const novoUsuario = await app.criarUsuario('novo_usuario_steam');
  const admin = await app.criarUsuario('admin_curador_steam', { isAdmin: true });
  const steamId = await app.criarPlataforma('Steam');

  const jogoPosseRes = await app.pool.query(
    `INSERT INTO jogos (titulo, plataforma, lancamento) VALUES ('Nome Alternativo No Catalogo', 'Steam', '2020-01-01') RETURNING id`
  );
  const jogoPosseId = jogoPosseRes.rows[0].id;
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo) VALUES ($1, $2, $3, '1237970')`,
    [donoAnterior.id, jogoPosseId, steamId]
  );

  const jogoAdminRes = await app.pool.query(
    `INSERT INTO jogos (titulo, plataforma, lancamento) VALUES ('Jogo Curado Pelo Admin', 'Steam', '2021-01-01') RETURNING id`
  );
  const jogoAdminId = jogoAdminRes.rows[0].id;
  await app.pool.query(
    `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo, jogo_id, resolvido_em)
     VALUES ($1, $2, '555999', 'Titulo Estranho Da Steam', $3, now())`,
    [admin.id, steamId, jogoAdminId]
  );

  // Sem autenticação: não ativa lookup por identificador_externo (não vaza appids)
  const anon = await (await get(
    `/jogos?titulo=${encodeURIComponent('Titanfall® 2')}&aproximado=1&plataforma_id=${steamId}&identificador_externo=1237970`
  )).json();
  assert.ok(!anon.filteredGames.some((g) => g.id === jogoPosseId));
  assert.equal(anon.buscaMeta.tem_vinculo_externo, false);

  // Autenticado (outro usuário): vínculo em posses aparece no topo com selo, sem vazar donoAnterior
  const authedPosse = await (await get(
    `/jogos?titulo=${encodeURIComponent('Titanfall® 2')}&aproximado=1&plataforma_id=${steamId}&identificador_externo=1237970`,
    { token: novoUsuario.token }
  )).json();
  assert.equal(authedPosse.filteredGames[0].id, jogoPosseId);
  assert.equal(authedPosse.filteredGames[0].vinculo_steam_conhecido, true);
  assert.equal(authedPosse.filteredGames[0].usuario_id, undefined);
  assert.equal(authedPosse.buscaMeta.tem_vinculo_externo, true);
  // E Titanfall 2 continua aparecendo logo abaixo pelo match de título
  assert.equal(authedPosse.filteredGames[1].titulo, 'Titanfall 2');

  // Autenticado: vínculo resolvido em importacoes_pendentes (modo curadoria admin) também é sugerido
  const authedAdminHist = await (await get(
    `/jogos?titulo=${encodeURIComponent('Titulo Estranho Da Steam')}&aproximado=1&plataforma_id=${steamId}&identificador_externo=555999`,
    { token: novoUsuario.token }
  )).json();
  assert.equal(authedAdminHist.filteredGames[0].id, jogoAdminId);
  assert.equal(authedAdminHist.filteredGames[0].vinculo_steam_conhecido, true);
});
