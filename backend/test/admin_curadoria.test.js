// Testes do perfil dedicado de administrador (is_admin = true):
// curadoria do catálogo global, isolamento social, exclusão segura e importador Steam.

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
const post = (path, opts) => authedFetch(app.baseUrl, path, { method: 'POST', ...opts });
const put = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PUT', ...opts });
const patch = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PATCH', ...opts });
const del = (path, opts) => authedFetch(app.baseUrl, path, { method: 'DELETE', ...opts });

test('GET /jogos expõe total_posses/total_logs e suporta filtros de curadoria (faltando) e ordenação (ordem)', async () => {
  const jogador = await app.criarUsuario('curadoria_jogador');
  const platId = await app.criarPlataforma('Steam');
  const genRes = await app.pool.query(
    "INSERT INTO generos (name) VALUES ('RPG') ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id"
  );
  const generoId = genRes.rows[0].id;

  const completoRes = await app.pool.query(
    `INSERT INTO jogos (titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, rawg_id, hltb_id)
     VALUES ('Alpha Completo', 'Steam', '2024-01-01', 600, 90, 'https://example.com/alpha.jpg', 1001, 2001)
     RETURNING id`
  );
  const completoId = completoRes.rows[0].id;
  await app.pool.query('INSERT INTO jogo_generos (game_id, genero_id) VALUES ($1, $2)', [completoId, generoId]);
  await app.criarPosse(jogador.id, completoId, platId);
  await app.pool.query(
    `INSERT INTO logs_jogo (usuario_id, jogo_id, status) VALUES ($1, $2, 'concluido')`,
    [jogador.id, completoId]
  );

  const semCapaRes = await app.pool.query(
    `INSERT INTO jogos (titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, rawg_id)
     VALUES ('Beta Sem Capa', 'Steam', '2024-02-01', 300, 80, '', 1002)
     RETURNING id`
  );
  const semCapaId = semCapaRes.rows[0].id;
  await app.pool.query('INSERT INTO jogo_generos (game_id, genero_id) VALUES ($1, $2)', [semCapaId, generoId]);

  const semMetaHltbRes = await app.pool.query(
    `INSERT INTO jogos (titulo, plataforma, lancamento, gameplay_minutos, metacritic, capa, rawg_id)
     VALUES ('Zeta Incompleto', 'Steam', '2024-03-01', NULL, NULL, 'https://example.com/zeta.jpg', NULL)
     RETURNING id`
  );
  const semMetaHltbId = semMetaHltbRes.rows[0].id;

  const resTodos = await get('/jogos');
  assert.equal(resTodos.status, 200);
  const todosBody = await resTodos.json();
  const alpha = todosBody.filteredGames.find((g) => g.id === completoId);
  assert.equal(alpha.total_posses, 1);
  assert.equal(alpha.total_logs, 1);

  const resSemCapa = await get('/jogos?faltando=sem_capa');
  assert.deepEqual((await resSemCapa.json()).filteredGames.map((g) => g.id), [semCapaId]);

  const resSemGeneros = await get('/jogos?faltando=sem_generos');
  assert.deepEqual((await resSemGeneros.json()).filteredGames.map((g) => g.id), [semMetaHltbId]);

  const resSemHltb = await get('/jogos?faltando=sem_hltb');
  assert.deepEqual((await resSemHltb.json()).filteredGames.map((g) => g.id), [semMetaHltbId]);

  const resSemMeta = await get('/jogos?faltando=sem_metacritic');
  assert.deepEqual((await resSemMeta.json()).filteredGames.map((g) => g.id), [semMetaHltbId]);

  const resSemRawg = await get('/jogos?faltando=sem_rawg');
  assert.deepEqual((await resSemRawg.json()).filteredGames.map((g) => g.id), [semMetaHltbId]);

  const resIncompletos = await get('/jogos?faltando=incompletos');
  const idsIncompletos = (await resIncompletos.json()).filteredGames.map((g) => g.id);
  assert.ok(idsIncompletos.includes(semCapaId));
  assert.ok(idsIncompletos.includes(semMetaHltbId));
  assert.ok(!idsIncompletos.includes(completoId));

  const resRecentes = await get('/jogos?ordem=recentes');
  const idsRecentes = (await resRecentes.json()).filteredGames.map((g) => g.id);
  assert.equal(idsRecentes[0], semMetaHltbId);
  assert.equal(idsRecentes[idsRecentes.length - 1], completoId);

  const resAntigos = await get('/jogos?ordem=antigos');
  const idsAntigos = (await resAntigos.json()).filteredGames.map((g) => g.id);
  assert.equal(idsAntigos[0], completoId);
  assert.equal(idsAntigos[idsAntigos.length - 1], semMetaHltbId);
});

test('PUT/DELETE /jogos/:id exigem is_admin e DELETE limpa importacoes_pendentes sem erro de FK', async () => {
  const comum = await app.criarUsuario('curadoria_comum');
  const admin = await app.criarUsuario('curadoria_admin', { isAdmin: true });
  const platId = await app.criarPlataforma('Steam');

  const jogoRes = await app.pool.query(
    `INSERT INTO jogos (titulo, plataforma, lancamento, rawg_id, hltb_id)
     VALUES ('Jogo Editavel', 'Steam', '2023-05-05', 501, 601)
     RETURNING id`
  );
  const jogoId = jogoRes.rows[0].id;

  // Vincula em importacoes_pendentes para garantir que DELETE não falhe por FK
  await app.pool.query(
    `INSERT INTO importacoes_pendentes (usuario_id, plataforma_id, identificador_externo, titulo, jogo_id, resolvido_em)
     VALUES ($1, $2, '999001', 'Jogo Editavel', $3, now())`,
    [admin.id, platId, jogoId]
  );

  const putComum = await put(`/jogos/${jogoId}`, {
    token: comum.token,
    body: { titulo: 'Invasao', plataforma: 'Steam', lancamento: '2023-05-05' },
  });
  assert.equal(putComum.status, 403);

  // Admin pode editar e remover vínculos rawg_id/hltb_id passando null
  const putAdmin = await put(`/jogos/${jogoId}`, {
    token: admin.token,
    body: {
      titulo: 'Jogo Corrigido',
      plataforma: 'Steam',
      lancamento: '2023-05-05',
      gameplay_minutos: 480,
      metacritic: 85,
      capa: 'https://example.com/ok.jpg',
      generos: [],
      rawg_id: null,
      hltb_id: null,
    },
  });
  assert.equal(putAdmin.status, 200);
  const atualizado = await putAdmin.json();
  assert.equal(atualizado.titulo, 'Jogo Corrigido');
  assert.equal(atualizado.rawg_id, null);
  assert.equal(atualizado.hltb_id, null);

  const delComum = await del(`/jogos/${jogoId}`, { token: comum.token });
  assert.equal(delComum.status, 403);

  const delAdmin = await del(`/jogos/${jogoId}`, { token: admin.token });
  assert.equal(delAdmin.status, 204);
});

test('Contas is_admin = true são ocultadas da busca social, perfis públicos e bloqueadas em vínculos', async () => {
  const jogador = await app.criarUsuario('social_jogador');
  const admin = await app.criarUsuario('admin_invisivel', { isAdmin: true });

  const buscaGeral = await get('/usuarios?limit=50', { token: jogador.token });
  assert.equal(buscaGeral.status, 200);
  const geralBody = await buscaGeral.json();
  assert.ok(!geralBody.usuarios.some((u) => u.id === admin.id));

  const buscaPorNome = await get('/usuarios?q=admin_invisivel', { token: jogador.token });
  assert.equal(buscaPorNome.status, 200);
  assert.deepEqual((await buscaPorNome.json()).usuarios, []);

  assert.equal((await get(`/usuarios/${admin.username}/perfil`, { token: jogador.token })).status, 404);
  assert.equal((await get(`/usuarios/${admin.username}/vinculos`, { token: jogador.token })).status, 404);
  assert.equal((await get(`/usuarios/${admin.username}/biblioteca`, { token: jogador.token })).status, 404);

  const vincularAdmin = await post('/vinculos', {
    token: jogador.token,
    body: { destinatario_id: admin.id, tipo: 'amizade' },
  });
  assert.equal(vincularAdmin.status, 404);

  const adminPedindoVinculo = await post('/vinculos', {
    token: admin.token,
    body: { destinatario_id: jogador.id, tipo: 'amizade' },
  });
  assert.equal(adminPedindoVinculo.status, 403);
});

test('Importador Steam como admin pula jogos já no catálogo, resolve sem criar posse e preserva appids resolvidos', async () => {
  const outroUsuario = await app.criarUsuario('steam_admin_outro');
  const admin = await app.criarUsuario('steam_admin_curador', { isAdmin: true });
  const steamPlatId = await app.criarPlataforma('Steam');

  // 1) Jogo já possuído por outro usuário com appid 100
  const jogoOutroId = await app.criarJogo('Jogo Do Outro Usuario');
  await app.pool.query(
    `INSERT INTO posses (usuario_id, jogo_id, plataforma_id, identificador_externo)
     VALUES ($1, $2, $3, '100')`,
    [outroUsuario.id, jogoOutroId, steamPlatId]
  );

  // 2) Jogo já existente no catálogo pelo título (mesmo sem posse Steam vinculada)
  await app.criarJogo('Hades');

  // 3) Jogo destino para resolver um pendente cujo título na Steam difere
  const jogoDestinoId = await app.criarJogo('Witcher 3 Wild Hunt');

  const linkRes = await post('/contas-plataforma', {
    token: admin.token,
    body: { plataforma_id: steamPlatId, identificador_externo: '76561198000000777' },
  });
  assert.equal(linkRes.status, 200);

  const originalFetch = globalThis.fetch;
  const originalSteamKey = process.env.STEAM_API_KEY;
  process.env.STEAM_API_KEY = 'fake-steam-key-admin-test';

  globalThis.fetch = async (url, options) => {
    const urlStr = String(url);
    if (urlStr.startsWith(app.baseUrl)) {
      return originalFetch(url, options);
    }
    if (urlStr.includes('IPlayerService/GetOwnedGames/v1')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            response: {
              games: [
                { appid: 100, name: 'Nome Diferente Mas Appid Ja Em Posse' },
                { appid: 200, name: '  hades  ' },
                { appid: 300, name: 'The Witcher® 3: Wild Hunt' },
                { appid: 400, name: 'Jogo Totalmente Novo Admin' },
              ],
            },
          };
        },
      };
    }
    if (urlStr.includes('IStoreBrowseService/GetItems/v1')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: { store_items: [] } };
        },
      };
    }
    throw new Error(`Fetch inesperado: ${urlStr}`);
  };

  try {
    // Primeira importação: pula appid 100 (posse de outro usuário) e appid 200 (título "Hades" já no catálogo)
    const imp1 = await post('/contas-plataforma/steam/importar', { token: admin.token });
    assert.equal(imp1.status, 200);
    const imp1Body = await imp1.json();
    assert.equal(imp1Body.total_steam, 4);
    assert.equal(imp1Body.novos_pendentes, 2);

    const pendRes = await get('/importacoes-pendentes', { token: admin.token });
    const pendentes = await pendRes.json();
    assert.deepEqual(
      pendentes.map((p) => p.identificador_externo).sort(),
      ['300', '400']
    );

    // Admin resolve o appid 300 contra jogoDestinoId -> NÃO cria posse para admin
    const pend300 = pendentes.find((p) => p.identificador_externo === '300');
    const resolveRes = await patch(`/importacoes-pendentes/${pend300.id}`, {
      token: admin.token,
      body: { jogo_id: jogoDestinoId },
    });
    assert.equal(resolveRes.status, 200);
    const resolveBody = await resolveRes.json();
    assert.equal(resolveBody.modo_catalogo, true);
    assert.equal(resolveBody.jogo_id, jogoDestinoId);

    const possesAdmin = await app.pool.query('SELECT * FROM posses WHERE usuario_id = $1', [admin.id]);
    assert.equal(possesAdmin.rows.length, 0);

    // Sair do modo importação (DELETE /importacoes-pendentes) limpa apenas não resolvidos (400), preservando 300
    const clearRes = await del('/importacoes-pendentes', { token: admin.token });
    assert.equal(clearRes.status, 204);

    // Segunda importação (ex.: outro SteamID64 com os mesmos jogos): agora pula 100, 200 E 300 (já resolvido pelo admin!)
    const imp2 = await post('/contas-plataforma/steam/importar', { token: admin.token });
    assert.equal(imp2.status, 200);
    const imp2Body = await imp2.json();
    assert.equal(imp2Body.novos_pendentes, 1);

    const pendRes2 = await get('/importacoes-pendentes', { token: admin.token });
    const pendentes2 = await pendRes2.json();
    assert.deepEqual(pendentes2.map((p) => p.identificador_externo), ['400']);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalSteamKey === undefined) delete process.env.STEAM_API_KEY;
    else process.env.STEAM_API_KEY = originalSteamKey;
  }
});
