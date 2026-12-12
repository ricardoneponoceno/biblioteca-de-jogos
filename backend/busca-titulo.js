// Normalização, correspondência tolerante e ranking de títulos do catálogo global.
//
// Camadas:
// - Nível 1 (normalizarBasico): remove símbolos comerciais/invisíveis (™, ®, ©, ℠),
//   acentos, aspas tipográficas/apóstrofos e substitui pontuação/separadores por espaço.
// - Nível 2 (normalizarCanonico): remove blocos (ano)/[...], sufixos comuns de edição
//   Steam, conectivos internos ("and") e normaliza numerais romanos <-> arábicos.
// - Nível 3 (fallback aproximado): acionado somente quando `permitirAproximado: true`
//   e os Níveis 1+2 não encontram nada; combina trigramas (estilo pg_trgm) com overlap
//   de tokens significativos tolerando erros leves de digitação (Levenshtein).

const TRADEMARK_E_CONTROLE_RE = /[\u2122\u00ae\u00a9\u2120\u200b-\u200f\u202a-\u202e\u2060\ufeff\u00ad]/g;
const APOSTROFOS_E_ASPAS_RE = /['’‘ʼ´`"“”«»]/g;
const PARENTESES_COLCHETES_RE = /\([^)]*\)|\[[^\]]*\]/g;
const ANO_PARENTESES_RE = /[(\[]\s*((?:19[7-9]\d|20\d{2}))\s*[)\]]/;
const NAO_ALNUM_RE = /[^a-z0-9\s]+/g;
const ESPACOS_RE = /\s+/g;

const SUFIXO_EDICAO_RE = new RegExp(
  '(?:\\s+|^)(?:' +
    'game\\s+of\\s+the\\s+year(?:\\s+edition)?|' +
    'goty(?:\\s+edition)?|' +
    '(?:digital\\s+)?(?:deluxe|ultimate|definitive|complete|enhanced|gold|platinum|' +
    'special|anniversary|legendary|standard|premium|extended|expanded|steam|pc|' +
    'classic|collectors?|royal|imperial|remastered|hd|legacy|original|launch|' +
    'day\\s+one|limited|digital)\\s+edition|' +
    'directors?\\s+cut|' +
    'final\\s+cut|' +
    'hd\\s+remaster(?:ed)?|' +
    'remastered|remaster|' +
    'hd|' +
    're\\s*release|' +
    'classic' +
    ')$',
  'i'
);

const MAPA_ROMANOS = {
  ii: '2',
  iii: '3',
  iv: '4',
  vi: '6',
  vii: '7',
  viii: '8',
  ix: '9',
  xi: '11',
  xii: '12',
  xiii: '13',
  xiv: '14',
  xv: '15',
  xvi: '16',
  xvii: '17',
  xviii: '18',
  xix: '19',
  xx: '20',
};

const MAPA_ROMANOS_POSICIONAL = {
  v: '5',
  x: '10',
};

const STOPWORDS_FUZZY = new Set([
  'the',
  'of',
  'a',
  'an',
  'in',
  'on',
  'at',
  'to',
  'for',
  'and',
  'or',
  'by',
  'with',
  'from',
  'de',
  'do',
  'da',
  'dos',
  'das',
  'e',
  'o',
  'os',
  'as',
  'em',
]);

function removerAcentos(texto) {
  if (typeof texto !== 'string' || !texto) return '';
  return texto
    .replace(/[øØ]/g, 'o')
    .replace(/[łŁ]/g, 'l')
    .replace(/[đĐ]/g, 'd')
    .replace(/ß/g, 'ss')
    .replace(/[æÆ]/g, 'ae')
    .replace(/[œŒ]/g, 'oe')
    .replace(/×/g, 'x')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
}

function extrairAnoConsulta(texto) {
  if (typeof texto !== 'string' || !texto) return null;
  const match = texto.match(ANO_PARENTESES_RE);
  return match ? parseInt(match[1], 10) : null;
}

function extrairAnoJogo(jogo) {
  if (!jogo) return null;
  const lanc = jogo.lancamento;
  if (lanc instanceof Date && !Number.isNaN(lanc.getTime())) {
    return lanc.getUTCFullYear();
  }
  if (typeof lanc === 'string' && lanc.length >= 4) {
    const ano = parseInt(lanc.slice(0, 4), 10);
    if (Number.isInteger(ano) && ano >= 1950 && ano <= 2100) {
      return ano;
    }
  }
  return extrairAnoConsulta(jogo.titulo);
}

/**
 * Nível 1: remove símbolos comerciais/invisíveis, acentos, apóstrofos/aspas
 * e normaliza pontuação/separadores em espaços.
 */
function normalizarBasico(texto) {
  if (typeof texto !== 'string' || !texto) return '';
  let s = texto.replace(TRADEMARK_E_CONTROLE_RE, '');
  s = removerAcentos(s).toLowerCase();
  s = s.replace(APOSTROFOS_E_ASPAS_RE, '');
  s = s.replace(NAO_ALNUM_RE, ' ');
  return s.replace(ESPACOS_RE, ' ').trim();
}

function normalizarTokensNivel2(textoBasico) {
  if (!textoBasico) return '';
  const tokens = textoBasico.split(' ').filter(Boolean);
  if (tokens.length === 0) return '';

  // Remove conectivo "and" interno (ex.: "DOOM and DOOM II" <-> "DOOM + DOOM II" / "Mount & Blade")
  const semConectivo = tokens.filter((tok, idx) => {
    if (tok === 'and' && idx > 0 && idx < tokens.length - 1 && tokens.length >= 3) {
      return false;
    }
    return true;
  });

  const base = semConectivo.length > 0 ? semConectivo : tokens;
  const convertidos = base.map((tok, idx) => {
    if (Object.prototype.hasOwnProperty.call(MAPA_ROMANOS, tok)) {
      return MAPA_ROMANOS[tok];
    }
    if (idx > 0 && base.length >= 2 && Object.prototype.hasOwnProperty.call(MAPA_ROMANOS_POSICIONAL, tok)) {
      return MAPA_ROMANOS_POSICIONAL[tok];
    }
    return tok;
  });

  return convertidos.join(' ');
}

/**
 * Nível 2: além do Nível 1, remove blocos entre parênteses/colchetes (ex.: "(1999)", "(2013)"),
 * remove sufixos comuns de edição Steam do final, elimina conectivo "and" interno e normaliza
 * numerais romanos <-> arábicos.
 */
function normalizarCanonico(texto) {
  if (typeof texto !== 'string' || !texto) return '';
  const semBlocos = texto.replace(PARENTESES_COLCHETES_RE, ' ');
  let s = normalizarBasico(semBlocos);
  if (!s) {
    s = normalizarBasico(texto);
  }
  while (s) {
    const semSufixo = s.replace(SUFIXO_EDICAO_RE, '').trim();
    if (!semSufixo || semSufixo === s) break;
    s = semSufixo;
  }
  return normalizarTokensNivel2(s);
}

function tokenCasaDireto(qTok, tTokens) {
  if (!qTok) return false;
  if (/^\d+$/.test(qTok) || qTok.length <= 2) {
    return tTokens.includes(qTok);
  }
  for (let i = 0; i < tTokens.length; i++) {
    const tTok = tTokens[i];
    if (tTok === qTok || tTok.startsWith(qTok)) {
      return true;
    }
  }
  return false;
}

function prepararTexto(texto) {
  const raw = typeof texto === 'string' ? texto.trim().toLowerCase() : '';
  const n1 = normalizarBasico(texto);
  const n2 = normalizarCanonico(texto);
  const tokensN2 = n2 ? n2.split(' ').filter(Boolean) : [];
  const tokensUnicos = Array.from(new Set(tokensN2));
  const compact = n2.replace(/\s+/g, '');
  return { raw, n1, n2, tokensN2, tokensUnicos, compact };
}

/**
 * Avalia correspondência direta (Níveis 1+2). Retorna `null` se não casar,
 * ou um score numérico (> 0) indicando a relevância.
 */
function pontuarCorrespondenciaDireta(qPrep, tPrep, anoQuery, anoJogo) {
  if (!qPrep.raw) return null;

  // Caso raro: busca composta apenas por símbolos (ex.: "™" ou "???")
  if (!qPrep.n1 && !qPrep.n2) {
    return tPrep.raw.includes(qPrep.raw) ? 50 : null;
  }

  let baseScore = null;

  if (tPrep.raw === qPrep.raw) {
    baseScore = 100;
  } else if (qPrep.n1 && tPrep.n1 === qPrep.n1) {
    baseScore = 95;
  } else if (qPrep.n2 && tPrep.n2 === qPrep.n2) {
    baseScore = 90;
  } else if (qPrep.compact.length >= 4 && tPrep.compact === qPrep.compact) {
    baseScore = 85;
  } else if ((qPrep.n1 && tPrep.n1.startsWith(qPrep.n1)) || (qPrep.n2 && tPrep.n2.startsWith(qPrep.n2))) {
    baseScore = 75;
  } else if ((qPrep.n1 && tPrep.n1.includes(qPrep.n1)) || (qPrep.n2 && tPrep.n2.includes(qPrep.n2))) {
    baseScore = 65;
  } else if (
    qPrep.tokensUnicos.length > 0 &&
    tPrep.tokensN2.length > 0 &&
    qPrep.tokensUnicos.every((tok) => tokenCasaDireto(tok, tPrep.tokensN2))
  ) {
    baseScore = 58;
  } else if (
    qPrep.tokensN2.length >= 2 &&
    qPrep.tokensN2[0] === 'the' &&
    tPrep.tokensN2.length > 0 &&
    Array.from(new Set(qPrep.tokensN2.slice(1))).every((tok) => tokenCasaDireto(tok, tPrep.tokensN2))
  ) {
    baseScore = 56;
  } else if (qPrep.compact.length >= 4 && tPrep.compact.includes(qPrep.compact)) {
    baseScore = 52;
  }

  if (baseScore === null) return null;

  let score = baseScore;
  if (anoQuery !== null && anoJogo !== null && anoQuery === anoJogo) {
    score += 4;
  }

  // Títulos mais próximos em comprimento ficam ligeiramente acima no desempate
  const refLen = qPrep.n2.length || qPrep.n1.length || qPrep.raw.length;
  const candLen = tPrep.n2.length || tPrep.n1.length || tPrep.raw.length;
  const diffLen = Math.abs(candLen - refLen);
  score -= Math.min(3, diffLen * 0.05);

  return score;
}

// --- Nível 3: Similaridade aproximada (trigramas + overlap de tokens com Levenshtein) ---

function gerarTrigramas(s) {
  if (!s) return new Set();
  const padded = `  ${s} `;
  const set = new Set();
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

function similaridadeTrigramas(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const setA = gerarTrigramas(a);
  const setB = gerarTrigramas(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const tri of setA) {
    if (setB.has(tri)) inter++;
  }
  // Coeficiente de Dice (mais estável para títulos curtos que Jaccard)
  return (2 * inter) / (setA.size + setB.size);
}

function distanciaLevenshteinLimitada(a, b, limite) {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > limite) return limite + 1;
  if (a === b) return 0;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  let prev = new Array(lenB + 1);
  let curr = new Array(lenB + 1);
  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let minLinha = curr[0];
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const custo = chA === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + custo);
      curr[j] = val;
      if (val < minLinha) minLinha = val;
    }
    if (minLinha > limite) return limite + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lenB];
}

function maxDistanciaTypo(tok) {
  if (/^\d+$/.test(tok) || tok.length <= 3) return 0;
  if (tok.length <= 6) return 1;
  return 2;
}

function tokensSignificativos(tokens) {
  const filtrados = tokens.filter((t) => !STOPWORDS_FUZZY.has(t));
  const base = filtrados.length > 0 ? filtrados : tokens;
  return Array.from(new Set(base));
}

function pontuarAproximado(qPrep, tPrep, anoQuery, anoJogo) {
  const qBase = qPrep.n2 || qPrep.n1;
  const tBase = tPrep.n2 || tPrep.n1;
  if (!qBase || qBase.length < 3 || !tBase) return null;

  const triBase = similaridadeTrigramas(qBase, tBase);
  const triCompact =
    qPrep.compact.length >= 3 && tPrep.compact.length >= 3
      ? similaridadeTrigramas(qPrep.compact, tPrep.compact)
      : 0;
  const trigramScore = Math.max(triBase, triCompact);

  const qSig = tokensSignificativos(qPrep.tokensN2);
  const tSig = tokensSignificativos(tPrep.tokensN2);

  let casadosQuery = 0;
  let maiorTokenCasado = 0;
  const tCasadosIdx = new Set();

  for (let i = 0; i < qSig.length; i++) {
    const qTok = qSig[i];
    const maxDist = maxDistanciaTypo(qTok);
    let melhorIdx = -1;
    let melhorDist = maxDist + 1;
    for (let j = 0; j < tSig.length; j++) {
      const tTok = tSig[j];
      if (qTok === tTok) {
        melhorIdx = j;
        melhorDist = 0;
        break;
      }
      if (maxDist > 0 && !/^\d+$/.test(tTok)) {
        const d = distanciaLevenshteinLimitada(qTok, tTok, maxDist);
        if (d <= maxDist && d < melhorDist) {
          melhorDist = d;
          melhorIdx = j;
        }
      }
    }
    if (melhorIdx !== -1) {
      casadosQuery++;
      tCasadosIdx.add(melhorIdx);
      if (!/^\d+$/.test(qTok) && qTok.length > maiorTokenCasado) {
        maiorTokenCasado = qTok.length;
      }
    }
  }

  const coberturaQuery = qSig.length > 0 ? casadosQuery / qSig.length : 0;
  const coberturaTitulo = tSig.length > 0 ? tCasadosIdx.size / tSig.length : 0;
  const f1Tokens =
    coberturaQuery + coberturaTitulo > 0
      ? (2 * coberturaQuery * coberturaTitulo) / (coberturaQuery + coberturaTitulo)
      : 0;

  let aceito = false;
  if (qSig.length === 1) {
    // Query de palavra única: exige boa similaridade por trigramas ou typo leve em token >= 4 chars
    aceito = trigramScore >= 0.48 || (casadosQuery === 1 && maiorTokenCasado >= 4 && trigramScore >= 0.30);
  } else {
    // Query multi-palavra: modo equilibrado (cobre typos, subtítulos divergentes e subconjuntos como "DOOM + DOOM II" -> "DOOM" / "DOOM II")
    const subconjuntoTituloForte =
      coberturaTitulo === 1 && casadosQuery >= 1 && maiorTokenCasado >= 4;
    aceito =
      trigramScore >= 0.45 ||
      (f1Tokens >= 0.55 && (maiorTokenCasado >= 3 || casadosQuery >= 2)) ||
      (casadosQuery >= 2 && coberturaQuery >= 0.5 && trigramScore >= 0.30) ||
      subconjuntoTituloForte;
  }

  if (!aceito) return null;

  let score = trigramScore * 0.55 + f1Tokens * 0.45;

  // Penalidade moderada quando a busca pede um número específico e o título tem outro número diferente
  const qNums = qSig.filter((t) => /^\d+$/.test(t));
  const tNums = tSig.filter((t) => /^\d+$/.test(t));
  if (qNums.length > 0 && tNums.length > 0 && !qNums.some((n) => tNums.includes(n))) {
    score -= 0.14;
  }

  if (anoQuery !== null && anoJogo !== null && anoQuery === anoJogo) {
    score += 0.08;
  }

  if (score < 0.32) return null;
  return score;
}

/**
 * Busca e ranqueia uma lista de jogos `{ id, titulo, lancamento }` contra `termo`.
 *
 * @param {Array<{id: number, titulo: string, lancamento?: string|Date|null}>} jogos
 * @param {string} termo
 * @param {{
 *   permitirAproximado?: boolean,
 *   limit?: number|null,
 *   idsVinculoExterno?: Set<number>|Array<number>,
 * }} [opcoes]
 */
function buscarTitulosNoCatalogo(jogos, termo, opcoes = {}) {
  const { permitirAproximado = false, limit = null, idsVinculoExterno = null } = opcoes;
  const vinculoSet =
    idsVinculoExterno instanceof Set
      ? idsVinculoExterno
      : new Set(Array.isArray(idsVinculoExterno) ? idsVinculoExterno : []);

  const qTexto = typeof termo === 'string' ? termo.trim() : '';
  const qPrep = prepararTexto(qTexto);
  const anoQuery = extrairAnoConsulta(qTexto);

  const diretos = [];
  const preparados = [];

  for (let i = 0; i < jogos.length; i++) {
    const jogo = jogos[i];
    const tPrep = prepararTexto(jogo.titulo);
    const anoJogo = extrairAnoJogo(jogo);
    preparados.push({ jogo, tPrep, anoJogo });

    if (qTexto) {
      const score = pontuarCorrespondenciaDireta(qPrep, tPrep, anoQuery, anoJogo);
      if (score !== null) {
        diretos.push({ jogo, score, vinculo: vinculoSet.has(jogo.id) });
      }
    }
  }

  let fallbackAproximado = false;
  let resultados = diretos;

  if (qTexto && diretos.length === 0 && permitirAproximado) {
    const aproximados = [];
    for (let i = 0; i < preparados.length; i++) {
      const { jogo, tPrep, anoJogo } = preparados[i];
      const score = pontuarAproximado(qPrep, tPrep, anoQuery, anoJogo);
      if (score !== null) {
        aproximados.push({ jogo, score, vinculo: vinculoSet.has(jogo.id) });
      }
    }
    if (aproximados.length > 0) {
      resultados = aproximados;
      fallbackAproximado = true;
    }
  }

  // Garante que jogos já vinculados ao mesmo appid/plataforma entrem sempre no topo
  const idsPresentes = new Set(resultados.map((r) => r.jogo.id));
  if (vinculoSet.size > 0) {
    for (let i = 0; i < jogos.length; i++) {
      const jogo = jogos[i];
      if (vinculoSet.has(jogo.id) && !idsPresentes.has(jogo.id)) {
        resultados.push({ jogo, score: 0, vinculo: true });
        idsPresentes.add(jogo.id);
      }
    }
  }

  resultados.sort((a, b) => {
    if (a.vinculo !== b.vinculo) return a.vinculo ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    const cmpTitulo = (a.jogo.titulo || '').localeCompare(b.jogo.titulo || '', 'pt-BR', { sensitivity: 'base' });
    if (cmpTitulo !== 0) return cmpTitulo;
    return a.jogo.id - b.jogo.id;
  });

  // Se o fallback aproximado retornou itens, limita a no máximo 10 (ou `limit` se menor)
  const limiteEfetivo = fallbackAproximado
    ? limit && limit > 0
      ? Math.min(limit, 10)
      : 10
    : limit && limit > 0
      ? limit
      : null;

  const finalList = limiteEfetivo ? resultados.slice(0, limiteEfetivo) : resultados;

  return {
    matches: finalList.map((r) => ({
      id: r.jogo.id,
      score: r.score,
      vinculo_steam_conhecido: r.vinculo,
    })),
    fallback_aproximado: fallbackAproximado,
    query_normalizada: qPrep.n2 || qPrep.n1 || qPrep.raw,
    tem_vinculo_externo: finalList.some((r) => r.vinculo),
  };
}

function tituloCorrespondeBusca(titulo, termo) {
  const qTexto = typeof termo === 'string' ? termo.trim() : '';
  if (!qTexto) return true;
  const qPrep = prepararTexto(qTexto);
  const tPrep = prepararTexto(titulo);
  return pontuarCorrespondenciaDireta(qPrep, tPrep, null, null) !== null;
}

module.exports = {
  removerAcentos,
  extrairAnoConsulta,
  extrairAnoJogo,
  normalizarBasico,
  normalizarCanonico,
  pontuarCorrespondenciaDireta,
  pontuarAproximado,
  buscarTitulosNoCatalogo,
  tituloCorrespondeBusca,
};
