// Testes unitários do motor de normalização e busca tolerante de títulos (backend/busca-titulo.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizarBasico,
  normalizarCanonico,
  extrairAnoConsulta,
  buscarTitulosNoCatalogo,
  tituloCorrespondeBusca,
} = require('../busca-titulo');

test('normalização remove símbolos comerciais, acentos, aspas tipográficas, pontuação e ano/edição', () => {
  assert.equal(normalizarBasico('Titanfall® 2'), 'titanfall 2');
  assert.equal(normalizarBasico('Batman™: Arkham Knight'), 'batman arkham knight');
  assert.equal(normalizarBasico('Amerzone: The Explorer’s Legacy (1999)'), 'amerzone the explorers legacy 1999');
  assert.equal(normalizarCanonico('Amerzone: The Explorer’s Legacy (1999)'), 'amerzone the explorers legacy');
  assert.equal(normalizarCanonico('FINAL FANTASY VII (2013)'), 'final fantasy 7');
  assert.equal(normalizarCanonico('DOOM + DOOM II'), 'doom doom 2');
  assert.equal(normalizarCanonico('DOOM & DOOM 2'), 'doom doom 2');
  assert.equal(normalizarCanonico('DOOM and DOOM II'), 'doom doom 2');
  assert.equal(normalizarCanonico('Pokémon: Let’s Go, Pikachu!'), 'pokemon lets go pikachu');
  assert.equal(normalizarCanonico('Ōkami HD'), 'okami');
  assert.equal(normalizarCanonico('The Witcher® 3: Wild Hunt - Game of the Year Edition'), 'the witcher 3 wild hunt');
  assert.equal(extrairAnoConsulta('Amerzone: The Explorer’s Legacy (1999)'), 1999);
  assert.equal(extrairAnoConsulta('FINAL FANTASY VII (2013)'), 2013);
  assert.equal(extrairAnoConsulta('Cyberpunk 2077'), null);
});

test('numerais romanos convertem corretamente sem corromper títulos começando por V ou X', () => {
  assert.equal(normalizarCanonico('Grand Theft Auto V'), 'grand theft auto 5');
  assert.equal(normalizarCanonico('Final Fantasy X'), 'final fantasy 10');
  assert.equal(normalizarCanonico('Metal Gear Solid V: The Phantom Pain'), 'metal gear solid 5 the phantom pain');
  assert.equal(normalizarCanonico('V Rising'), 'v rising');
  assert.equal(normalizarCanonico('X-COM: UFO Defense'), 'x com ufo defense');
});

test('encontra os 5 exemplos reais informados com ordenação por relevância e desempate por ano', () => {
  const catalogo = [
    { id: 1, titulo: "Amerzone - The Explorer's Legacy", lancamento: '1999-03-18' },
    { id: 2, titulo: "Amerzone: The Explorer's Legacy", lancamento: '2025-04-24' },
    { id: 3, titulo: 'ARK - Survival of the Fittest', lancamento: '2016-03-15' },
    { id: 4, titulo: 'ARK: Survival Evolved', lancamento: '2015-06-02' },
    { id: 5, titulo: 'DOOM + DOOM 2', lancamento: '2024-08-08' },
    { id: 6, titulo: 'DOOM II', lancamento: '1994-09-30' },
    { id: 7, titulo: 'DOOM', lancamento: '1993-12-10' },
    { id: 8, titulo: 'Final Fantasy VII', lancamento: '1997-01-31' },
    { id: 9, titulo: 'Final Fantasy VII Remake', lancamento: '2020-04-10' },
    { id: 10, titulo: 'Titanfall 2', lancamento: '2016-10-28' },
    { id: 11, titulo: 'Titanfall', lancamento: '2014-03-11' },
    { id: 12, titulo: 'Titanfall 2077', lancamento: '2077-01-01' },
  ];

  // 1. Amerzone: The Explorer’s Legacy (1999) — 1999 acima do remake de 2025
  const rAmerzone = buscarTitulosNoCatalogo(catalogo, 'Amerzone: The Explorer’s Legacy (1999)', { permitirAproximado: true });
  assert.equal(rAmerzone.fallback_aproximado, false);
  assert.deepEqual(rAmerzone.matches.map((m) => m.id), [1, 2]);

  // 2. ARK: Survival Of The Fittest
  const rArk = buscarTitulosNoCatalogo(catalogo, 'ARK: Survival Of The Fittest', { permitirAproximado: true });
  assert.equal(rArk.fallback_aproximado, false);
  assert.equal(rArk.matches[0].id, 3);

  // 3. DOOM + DOOM II — DOOM + DOOM 2 em #1
  const rDoom = buscarTitulosNoCatalogo(catalogo, 'DOOM + DOOM II', { permitirAproximado: true });
  assert.equal(rDoom.fallback_aproximado, false);
  assert.equal(rDoom.matches[0].id, 5);

  // 4. FINAL FANTASY VII (2013) — Final Fantasy VII em #1, Remake abaixo
  const rFf7 = buscarTitulosNoCatalogo(catalogo, 'FINAL FANTASY VII (2013)', { permitirAproximado: true });
  assert.equal(rFf7.fallback_aproximado, false);
  assert.deepEqual(rFf7.matches.map((m) => m.id), [8, 9]);

  // 5. Titanfall® 2 — Titanfall 2 em #1 (sem trazer Titanfall 1)
  const rTf2 = buscarTitulosNoCatalogo(catalogo, 'Titanfall® 2', { permitirAproximado: true });
  assert.equal(rTf2.fallback_aproximado, false);
  assert.equal(rTf2.matches[0].id, 10);
  assert.ok(!rTf2.matches.some((m) => m.id === 11));
});

test('encontra formas compactas, artigo inicial The omitido e edições Steam no nível direto', () => {
  const catalogo = [
    { id: 1, titulo: "Marvel's Spider-Man Remastered", lancamento: '2022-08-12' },
    { id: 2, titulo: 'S.T.A.L.K.E.R.: Shadow of Chernobyl', lancamento: '2007-03-20' },
    { id: 3, titulo: 'Warhammer 40,000: Space Marine', lancamento: '2011-09-06' },
    { id: 4, titulo: 'Witcher 3: Wild Hunt', lancamento: '2015-05-19' },
    { id: 5, titulo: 'The Elder Scrolls V: Skyrim', lancamento: '2011-11-11' },
  ];

  assert.equal(buscarTitulosNoCatalogo(catalogo, 'spiderman').matches[0].id, 1);
  assert.equal(buscarTitulosNoCatalogo(catalogo, 'STALKER').matches[0].id, 2);
  assert.equal(buscarTitulosNoCatalogo(catalogo, 'Warhammer 40000').matches[0].id, 3);
  assert.equal(buscarTitulosNoCatalogo(catalogo, 'The Witcher® 3: Wild Hunt - GOTY Edition').matches[0].id, 4);
  assert.equal(buscarTitulosNoCatalogo(catalogo, 'The Elder Scrolls 5: Skyrim Special Edition').matches[0].id, 5);
});

test('fallback aproximado (Nível 3) cobre typos e títulos parcialmente divergentes sem poluir inexistentes', () => {
  const catalogo = [
    { id: 1, titulo: 'Titanfall 2', lancamento: '2016-10-28' },
    { id: 2, titulo: 'ARK: Survival Evolved', lancamento: '2015-06-02' },
    { id: 3, titulo: 'DOOM', lancamento: '1993-12-10' },
    { id: 4, titulo: 'Hollow Knight', lancamento: '2017-02-24' },
    { id: 5, titulo: 'Stardew Valley', lancamento: '2016-02-26' },
  ];

  // Sem permitirAproximado (modo Catálogo): typo não entra
  const semFuzzy = buscarTitulosNoCatalogo(catalogo, 'Titenfall 2', { permitirAproximado: false });
  assert.equal(semFuzzy.matches.length, 0);
  assert.equal(semFuzzy.fallback_aproximado, false);

  // Com permitirAproximado (modais): typo encontra Titanfall 2
  const comTypo = buscarTitulosNoCatalogo(catalogo, 'Titenfall 2', { permitirAproximado: true });
  assert.equal(comTypo.fallback_aproximado, true);
  assert.equal(comTypo.matches[0].id, 1);

  // Subtítulo divergente: ARK: Survival Of The Fittest encontra ARK: Survival Evolved no fallback
  const arkFallback = buscarTitulosNoCatalogo(catalogo, 'ARK: Survival Of The Fittest', { permitirAproximado: true });
  assert.equal(arkFallback.fallback_aproximado, true);
  assert.equal(arkFallback.matches[0].id, 2);

  // Bundle sem bundle no catálogo: DOOM + DOOM II encontra DOOM no fallback
  const doomFallback = buscarTitulosNoCatalogo(catalogo, 'DOOM + DOOM II', { permitirAproximado: true });
  assert.equal(doomFallback.fallback_aproximado, true);
  assert.equal(doomFallback.matches[0].id, 3);

  // Jogo inexistente sem nada parecido retorna lista vazia limpa
  const inexistente = buscarTitulosNoCatalogo(catalogo, 'Balatro Zxqwerty', { permitirAproximado: true });
  assert.equal(inexistente.matches.length, 0);
  assert.equal(inexistente.fallback_aproximado, false);
});

test('idsVinculoExterno posiciona o jogo conhecido no topo mesmo com título diferente', () => {
  const catalogo = [
    { id: 10, titulo: 'Biohazard 7', lancamento: '2017-01-24' },
    { id: 20, titulo: 'Resident Evil 7', lancamento: '2017-01-24' },
  ];

  const res = buscarTitulosNoCatalogo(catalogo, 'Resident Evil 7: Biohazard', {
    permitirAproximado: true,
    idsVinculoExterno: new Set([10]),
  });
  assert.equal(res.tem_vinculo_externo, true);
  assert.equal(res.matches[0].id, 10);
  assert.equal(res.matches[0].vinculo_steam_conhecido, true);
});

test('tituloCorrespondeBusca (filtros client-side) casa variações de pontuação, símbolos, ano e romanos', () => {
  assert.equal(tituloCorrespondeBusca('Titanfall 2', 'Titanfall® 2'), true);
  assert.equal(tituloCorrespondeBusca('Final Fantasy VII', 'FINAL FANTASY 7 (2013)'), true);
  assert.equal(tituloCorrespondeBusca("Amerzone: The Explorer's Legacy", 'Amerzone - The Explorer’s Legacy (1999)'), true);
  assert.equal(tituloCorrespondeBusca('DOOM + DOOM 2', 'DOOM & DOOM II'), true);
  assert.equal(tituloCorrespondeBusca('Stardew Valley', 'Titanfall® 2'), false);
});
