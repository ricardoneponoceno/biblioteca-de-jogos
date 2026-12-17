// Issue #40: Comentários compartilhados por jogo (baseados em logs_jogo.comentarios)
// — testes de GET /jogos/:id/comentarios e contagem total_comentarios em
// GET /biblioteca, GET /usuarios/:username/biblioteca e GET /jogos.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, authedFetch } = require('../test-support/testapp');

let app;

before(async () => {
  app = await startTestApp();
});

after(async () => {
  await app.close();
});

const get = (path, opts) => authedFetch(app.baseUrl, path, { method: 'GET', ...opts });
const put = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PUT', ...opts });
const patch = (path, opts) => authedFetch(app.baseUrl, path, { method: 'PATCH', ...opts });
const del = (path, opts) => authedFetch(app.baseUrl, path, { method: 'DELETE', ...opts });

test('GET /jogos/:id/comentarios exige autenticação (401)', async () => {
  const res = await get('/jogos/1/comentarios');
  assert.equal(res.status, 401);
});

test('GET /jogos/:id/comentarios valida id inválido (400) e jogo inexistente (404)', async () => {
  const eu = await app.criarUsuario('com_val1');

  const resInvalido = await get('/jogos/abc/comentarios', { token: eu.token });
  assert.equal(resInvalido.status, 400);

  const resNotFound = await get('/jogos/999999/comentarios', { token: eu.token });
  assert.equal(resNotFound.status, 404);
});

test('GET /jogos/:id/comentarios lista reviews preenchidas de todos os usuários, prioriza o próprio no topo e ordena demais por updated_at DESC', async () => {
  const eu = await app.criarUsuario('com_eu1');
  const outroAntigo = await app.criarUsuario('com_antigo1');
  const outroRecente = await app.criarUsuario('com_recente1');
  const semTexto = await app.criarUsuario('com_semtexto1');

  const snes = await app.criarPlataforma('SNES-com-1');
  const steam = await app.criarPlataforma('Steam-com-1');
  const jogo = await app.criarJogo('Hollow Knight');

  await patch('/perfil', {
    token: outroRecente.token,
    body: { avatar_url: 'https://exemplo.com/avatar-recente.png' },
  });

  // Usuário sem vínculo cria log antigo com comentário
  await put(`/logs-jogo/${jogo}`, {
    token: outroAntigo.token,
    body: {
      status: 'concluido',
      nota: 9.0,
      progresso_minutos: 1800,
      plataforma_id: snes,
      data_termino: '2026-10-10',
      comentarios: 'Comentário mais antigo.',
    },
  });

  // Garante timestamp distinto entre comentários
  await app.pool.query(
    `UPDATE logs_jogo SET updated_at = now() - interval '2 hours' WHERE usuario_id = $1 AND jogo_id = $2`,
    [outroAntigo.id, jogo]
  );

  // Usuário sem vínculo cria log mais recente com comentário
  await put(`/logs-jogo/${jogo}`, {
    token: outroRecente.token,
    body: {
      status: 'em_andamento',
      nota: 8.5,
      progresso_minutos: 620,
      plataforma_id: steam,
      comentarios: 'Linha 1\nLinha 2 da review.',
    },
  });
  await app.pool.query(
    `UPDATE logs_jogo SET updated_at = now() - interval '5 minutes' WHERE usuario_id = $1 AND jogo_id = $2`,
    [outroRecente.id, jogo]
  );

  // Usuário que deu nota sem comentário não entra na lista de comentários, mas entra na nota_media
  await put(`/logs-jogo/${jogo}`, {
    token: semTexto.token,
    body: {
      status: 'concluido',
      nota: 10,
      comentarios: '   ',
    },
  });

  // Meu próprio comentário (mais antigo ainda no banco, mas deve aparecer em 1º por ser eh_meu)
  await put(`/logs-jogo/${jogo}`, {
    token: eu.token,
    body: {
      status: 'concluido',
      nota: 9.5,
      progresso_minutos: 2400,
      plataforma_id: steam,
      data_termino: '2026-11-15',
      comentarios: 'Meu comentário pessoal sobre o jogo.',
    },
  });
  await app.pool.query(
    `UPDATE logs_jogo SET updated_at = now() - interval '1 day' WHERE usuario_id = $1 AND jogo_id = $2`,
    [eu.id, jogo]
  );

  const res = await get(`/jogos/${jogo}/comentarios`, { token: eu.token });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.jogo.id, jogo);
  assert.equal(body.jogo.titulo, 'Hollow Knight');
  assert.equal(body.jogo.total_comentarios, 3);
  assert.equal(body.jogo.total_avaliacoes, 4);
  // Média de (9.0 + 8.5 + 10.0 + 9.5) / 4 = 37 / 4 = 9.25 -> ROUND(..., 1) = 9.3
  assert.equal(body.jogo.nota_media, 9.3);

  assert.equal(body.comentarios.length, 3);
  assert.deepEqual(
    body.comentarios.map((c) => c.username),
    [eu.username, outroRecente.username, outroAntigo.username]
  );
  assert.equal(body.comentarios[0].eh_meu, true);
  assert.equal(body.comentarios[1].eh_meu, false);
  assert.equal(body.comentarios[1].avatar_url, 'https://exemplo.com/avatar-recente.png');
  assert.equal(body.comentarios[1].comentarios, 'Linha 1\nLinha 2 da review.');
  assert.equal(body.comentarios[1].plataforma_nome, 'Steam-com-1');
  assert.equal(body.comentarios[1].progresso_minutos, 620);
  assert.equal(body.comentarios[2].nota, 9);
  assert.equal(body.comentarios[2].plataforma_nome, 'SNES-com-1');

  assert.ok(body.meu_log);
  assert.equal(body.meu_log.status, 'concluido');
  assert.equal(body.meu_log.nota, 9.5);
  assert.equal(body.meu_log.comentarios, 'Meu comentário pessoal sobre o jogo.');
});

test('GET /jogos/:id/comentarios retorna meu_log mesmo quando o usuário só registrou status/nota sem comentário', async () => {
  const eu = await app.criarUsuario('com_meulog1');
  const jogo = await app.criarJogo('Celeste');

  await put(`/logs-jogo/${jogo}`, {
    token: eu.token,
    body: { status: 'pausado', nota: 8.0 },
  });

  const res = await get(`/jogos/${jogo}/comentarios`, { token: eu.token });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.comentarios.length, 0);
  assert.equal(body.jogo.total_comentarios, 0);
  assert.ok(body.meu_log);
  assert.equal(body.meu_log.status, 'pausado');
  assert.equal(body.meu_log.nota, 8);
  assert.equal(body.meu_log.comentarios, null);
});

test('total_comentarios reflete em GET /biblioteca, GET /usuarios/:username/biblioteca e GET /jogos', async () => {
  const u1 = await app.criarUsuario('com_cnt1');
  const u2 = await app.criarUsuario('com_cnt2');
  const steam = await app.criarPlataforma('Steam-com-cnt');
  const jogo = await app.criarJogo('Disco Elysium Contagem');

  await app.criarPosse(u1.id, jogo, steam);

  // Inicialmente 0 comentários
  const bib0 = await (await get('/biblioteca', { token: u1.token })).json();
  assert.equal(bib0[0].total_comentarios, 0);

  // Dois usuários comentam (u2 nem tem posse)
  await put(`/logs-jogo/${jogo}`, {
    token: u1.token,
    body: { status: 'concluido', comentarios: 'Escrita fantástica.' },
  });
  await put(`/logs-jogo/${jogo}`, {
    token: u2.token,
    body: { status: 'em_andamento', comentarios: 'Muito bom até agora.' },
  });

  const bib2 = await (await get('/biblioteca', { token: u1.token })).json();
  assert.equal(bib2[0].total_comentarios, 2);

  const perfilBib = await (await get(`/usuarios/${u1.username}/biblioteca`, { token: u2.token })).json();
  assert.equal(perfilBib[0].total_comentarios, 2);

  const catalogo = await (await get(`/jogos?titulo=${encodeURIComponent('Disco Elysium Contagem')}`)).json();
  assert.equal(catalogo.filteredGames.length, 1);
  assert.equal(catalogo.filteredGames[0].total_comentarios, 2);

  // Ao remover o log do u2, volta para 1
  await del(`/logs-jogo/${jogo}`, { token: u2.token });
  const bib1 = await (await get('/biblioteca', { token: u1.token })).json();
  assert.equal(bib1[0].total_comentarios, 1);
});

test('GET /usuarios/:username/biblioteca retorna meu_log_status do visitante (normal e em_comum) para proteção de spoilers (#42)', async () => {
  const dono = await app.criarUsuario('spoil_dono1');
  const visitante = await app.criarUsuario('spoil_vis1');
  const steam = await app.criarPlataforma('Steam-spoil-1');
  const jogo = await app.criarJogo('Outer Wilds Spoiler');

  await app.criarPosse(dono.id, jogo, steam);
  await app.criarPosse(visitante.id, jogo, steam);

  // Cria amizade aceita para permitir testar ?em_comum=true
  await app.pool.query(
    `INSERT INTO vinculos (solicitante_id, destinatario_id, tipo, status) VALUES ($1, $2, 'amizade', 'aceito')`,
    [dono.id, visitante.id]
  );

  // Dono concluiu e comentou
  await put(`/logs-jogo/${jogo}`, {
    token: dono.token,
    body: { status: 'concluido', comentarios: 'Final incrível com spoiler!' },
  });

  // Visitante ainda não tem log -> meu_log_status deve ser null
  const perfilSemLog = await (await get(`/usuarios/${dono.username}/biblioteca`, { token: visitante.token })).json();
  assert.equal(perfilSemLog[0].log_status, 'concluido');
  assert.equal(perfilSemLog[0].meu_log_status, null);

  // Visitante marca como em_andamento
  await put(`/logs-jogo/${jogo}`, {
    token: visitante.token,
    body: { status: 'em_andamento' },
  });

  const perfilEmAndamento = await (await get(`/usuarios/${dono.username}/biblioteca`, { token: visitante.token })).json();
  assert.equal(perfilEmAndamento[0].meu_log_status, 'em_andamento');

  const perfilEmComum = await (await get(`/usuarios/${dono.username}/biblioteca?em_comum=true`, { token: visitante.token })).json();
  assert.equal(perfilEmComum[0].meu_log_status, 'em_andamento');

  // Visitante conclui o jogo -> meu_log_status passa a 'concluido'
  await put(`/logs-jogo/${jogo}`, {
    token: visitante.token,
    body: { status: 'concluido', data_termino: '2026-12-07' },
  });

  const perfilConcluido = await (await get(`/usuarios/${dono.username}/biblioteca`, { token: visitante.token })).json();
  assert.equal(perfilConcluido[0].meu_log_status, 'concluido');
});

test('GET /jogos/:id/comentarios retorna minhas_posses apenas do usuário autenticado', async () => {
  const eu = await app.criarUsuario('com_mp_eu');
  const outro = await app.criarUsuario('com_mp_outro');
  const sw = await app.criarPlataforma('Switch-com-mp');
  const steam = await app.criarPlataforma('Steam-com-mp');
  const gog = await app.criarPlataforma('GOG-com-mp');
  const jogo = await app.criarJogo('Bayonetta Com MP');

  await app.criarPosse(eu.id, jogo, sw, { midia_fisica: true });
  await app.criarPosse(eu.id, jogo, steam, { midia_fisica: false });
  await app.criarPosse(outro.id, jogo, gog, { midia_fisica: false });

  const body = await (await get(`/jogos/${jogo}/comentarios`, { token: eu.token })).json();
  assert.deepEqual(
    body.minhas_posses.map((p) => ({ nome: p.plataforma_nome, fisica: p.midia_fisica })),
    [
      { nome: 'Steam-com-mp', fisica: false },
      { nome: 'Switch-com-mp', fisica: true },
    ]
  );
});
