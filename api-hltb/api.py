import collections
import concurrent.futures
from difflib import SequenceMatcher
import os
import re
import threading
import time
import unicodedata
from flask import Flask, jsonify, request
from flask_cors import CORS
from howlongtobeatpy import HowLongToBeat

app = Flask(__name__)

# --- Configuração de CORS Dinâmica ---
origins = os.environ.get('CORS_ORIGIN', '').split(',')
if not origins or origins == ['']:
    print("AVISO: A variável de ambiente CORS_ORIGIN não está definida. CORS não estará ativo.")
CORS(app, resources={r"/*": {"origins": origins}})

RATE_LIMIT_MAX = int(os.environ.get('RATE_LIMIT_MAX', '30'))
RATE_LIMIT_WINDOW = int(os.environ.get('RATE_LIMIT_WINDOW', '60'))
_rate_lock = threading.Lock()
_rate_buckets = collections.defaultdict(collections.deque)


def _client_ip():
    cf_ip = request.headers.get('CF-Connecting-IP')
    if cf_ip:
        return cf_ip.strip()
    xff = request.headers.get('X-Forwarded-For')
    if xff:
        return xff.split(',')[0].strip()
    return request.remote_addr or 'unknown'


@app.before_request
def enforce_rate_limit():
    if request.method == 'OPTIONS':
        return None
    now = time.monotonic()
    cutoff = now - RATE_LIMIT_WINDOW
    ip = _client_ip()
    with _rate_lock:
        bucket = _rate_buckets[ip]
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= RATE_LIMIT_MAX:
            return jsonify({"error": "Limite de requisições excedido. Aguarde um momento e tente novamente."}), 429
        bucket.append(now)
    return None

# Quantos candidatos no máximo devolver numa busca por título.
MAX_RESULTS = 15

# Quanto esperamos o HowLongToBeat antes de desistir. Uma busca saudável leva
# entre 3 e 6 segundos, então 15 é folga sem virar espera infinita.
UPSTREAM_TIMEOUT = 15

# A howlongtobeatpy não expõe timeout — nem no construtor, nem no search(). O
# limite então é imposto por fora: a chamada roda numa thread e a requisição
# desiste de esperar por ela. A thread órfã termina sozinha depois; o que
# importa é que a requisição HTTP não fica pendurada até o gunicorn matar o
# worker, derrubando junto quem mais estivesse sendo atendido por ele.
_executor = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="hltb")


# Expressões de normalização para lidar com títulos vindos da Steam e digitação livre.
_TRADEMARK_E_CONTROLE_RE = re.compile(r'[\u2122\u00ae\u00a9\u2120\u200b-\u200f\u202a-\u202e\u2060\ufeff\u00ad]')
_ASPAS_SIMPLES_RE = re.compile(r"[’‘ʼ´`]")
_ASPAS_DUPLAS_RE = re.compile(r'[“”«»]')
_SEPARADORES_RE = re.compile(r'[:;\-–—―‐‑−/\\_|•·~]+')
_ESPACOS_RE = re.compile(r'\s+')
_PARENTESES_COLCHETES_RE = re.compile(r'\([^)]*\)|\[[^\]]*\]')
_ANO_PARENTESES_RE = re.compile(r'[\(\[]\s*((?:19[7-9]\d|20\d{2}))\s*[\)\]]')
_PONTUACAO_NAO_ALNUM_RE = re.compile(r'[^\w\s]|_', re.UNICODE)
_SUFIXO_EDICAO_RE = re.compile(
    r'(?:\s+|^)(?:'
    r'game\s+of\s+the\s+year(?:\s+edition)?|'
    r'goty(?:\s+edition)?|'
    r'(?:digital\s+)?(?:deluxe|ultimate|definitive|complete|enhanced|gold|platinum|'
    r'special|anniversary|legendary|standard|premium|extended|expanded|steam|pc|'
    r'classic|collectors?|royal|imperial|remastered|hd)\s+edition|'
    r'directors?\s+cut|'
    r'final\s+cut|'
    r'hd\s+remaster(?:ed)?|'
    r'remastered|remaster|'
    r'hd|'
    r're\s*release'
    r')$',
    re.IGNORECASE,
)


def remover_acentos(texto):
    """Remove marcas diacríticas (ex.: Pokémon -> Pokemon, Ōkami -> Okami)."""
    decomposed = unicodedata.normalize('NFKD', texto)
    return ''.join(c for c in decomposed if not unicodedata.combining(c))


def sanitizar_consulta(query):
    """Nível 1 (sempre): limpa símbolos comerciais e separadores que quebram o HLTB."""
    if not isinstance(query, str):
        return ''
    s = _TRADEMARK_E_CONTROLE_RE.sub('', query)
    s = _ASPAS_SIMPLES_RE.sub("'", s)
    s = _ASPAS_DUPLAS_RE.sub('"', s)
    s = _SEPARADORES_RE.sub(' ', s)
    s = _ESPACOS_RE.sub(' ', s).strip()
    return s


def simplificar_fallback(query):
    """Nível 2 (só se Nível 1 retornar 0): remove (ano), sufixos de edição, acentos e pontuação residual."""
    if not isinstance(query, str):
        return ''
    s = _PARENTESES_COLCHETES_RE.sub(' ', query)
    s = sanitizar_consulta(s)
    s = remover_acentos(s)
    s = s.replace("'", '').replace('"', '')
    s = _PONTUACAO_NAO_ALNUM_RE.sub(' ', s)
    s = _ESPACOS_RE.sub(' ', s).strip()
    while s:
        stripped = _SUFIXO_EDICAO_RE.sub('', s).strip()
        if not stripped or stripped == s:
            break
        s = stripped
    return s


def extrair_ano_consulta(query):
    """Extrai um ano de 4 dígitos entre parênteses/colchetes (ex.: '(2023)') para desempate."""
    if not isinstance(query, str):
        return None
    m = _ANO_PARENTESES_RE.search(query)
    return int(m.group(1)) if m else None


def normalizar_para_comparacao(texto):
    """Normaliza string para cálculo de similaridade case/acento/pontuação-insensível."""
    if not isinstance(texto, str) or not texto:
        return ''
    s = _TRADEMARK_E_CONTROLE_RE.sub('', texto)
    s = remover_acentos(s).lower()
    s = _ASPAS_SIMPLES_RE.sub("'", s).replace("'", '').replace('"', '')
    s = _PONTUACAO_NAO_ALNUM_RE.sub(' ', s)
    return _ESPACOS_RE.sub(' ', s).strip()


def _similaridade_texto(norm_q, target):
    norm_t = normalizar_para_comparacao(target)
    if not norm_q or not norm_t:
        return 0.0
    if norm_q == norm_t:
        return 1.0
    score = SequenceMatcher(None, norm_q, norm_t).ratio()
    q_tokens = norm_q.split()
    t_tokens = norm_t.split()
    t_set = set(t_tokens)
    if q_tokens and all(tok in t_set for tok in q_tokens):
        score = min(0.99, score + 0.08)
    q_nums = [tok for tok in q_tokens if tok.isdigit()]
    if q_nums and not any(n in t_set for n in q_nums):
        score = max(0.0, score - 0.12)
    return score


def calcular_similaridade(query_base, entry, ano_alvo=None):
    """Retorna (sort_score, similarity_publica) usando comparação normalizada."""
    norm_q = normalizar_para_comparacao(query_base)
    score_name = _similaridade_texto(norm_q, getattr(entry, 'game_name', None))
    score_alias = _similaridade_texto(norm_q, getattr(entry, 'game_alias', None))
    public_similarity = round(min(1.0, max(0.0, max(score_name, score_alias))), 4)

    year_match = False
    release_world = getattr(entry, 'release_world', None)
    if ano_alvo is not None and release_world is not None:
        try:
            year_match = int(release_world) == ano_alvo
        except (TypeError, ValueError):
            year_match = False

    sort_score = public_similarity + (0.05 if (year_match and public_similarity >= 0.7) else 0.0)
    return sort_score, public_similarity


def com_timeout(fn, *args, timeout=UPSTREAM_TIMEOUT):
    """Roda `fn` no executor e desiste depois de `timeout` segundos."""
    return _executor.submit(fn, *args).result(timeout=timeout)


def _hltb_search(termo):
    """Consulta a howlongtobeatpy em minúsculas e sem descartar por threshold case-sensitive."""
    return HowLongToBeat(input_minimum_similarity=0.0).search(
        termo.lower(),
        similarity_case_sensitive=False,
    )


def falha_upstream(e):
    """Traduz uma falha de consulta num status HTTP honesto, sem vazar detalhe interno.

    O `details` antigo devolvia a exceção crua ao cliente — mensagem de scraping,
    caminho de arquivo, às vezes pedaço do HTML da página. Isso agora vai só para
    o log do servidor, e o cliente recebe uma frase que dá para mostrar na tela.
    """
    app.logger.warning("Falha ao consultar o HowLongToBeat: %s", e)
    if isinstance(e, concurrent.futures.TimeoutError):
        return jsonify({"error": "O HowLongToBeat demorou demais para responder."}), 504
    return jsonify({"error": "Não foi possível consultar o HowLongToBeat."}), 502


def serialize(entry, similarity=None):
    """Converte um HowLongToBeatEntry no formato que o app consome."""
    return {
        "hltb_id": entry.game_id,
        "name": entry.game_name,
        "year": entry.release_world,        # ano de lançamento (pode ser None)
        "image_url": entry.game_image_url,
        "similarity": entry.similarity if similarity is None else similarity,
        "times": {
            "main_story": entry.main_story,
            "main_extra": entry.main_extra,
            "completionist": entry.completionist,
        },
    }


def _executar_busca(raw_query):
    """Executa busca em até 2 níveis (sanitização segura + fallback simplificado)."""
    if not isinstance(raw_query, str) or not raw_query.strip():
        return jsonify({"error": "Informe um termo de busca."}), 400

    primary_query = sanitizar_consulta(raw_query)
    if not primary_query:
        return jsonify({
            "results": [],
            "query_original": raw_query,
            "query_used": "",
            "fallback_used": False,
        })

    deadline = time.monotonic() + UPSTREAM_TIMEOUT
    try:
        results = com_timeout(_hltb_search, primary_query, timeout=UPSTREAM_TIMEOUT)
    except Exception as e:
        return falha_upstream(e)

    # A howlongtobeatpy retorna None em falha upstream (403/429/erro HTTP) e []
    # quando a busca completou sem resultados. Não mascarar None como lista vazia
    # nem disparar fallback sobre um upstream já rejeitando requisições.
    if results is None:
        return falha_upstream(RuntimeError("Resposta vazia/rejeitada pelo HowLongToBeat"))

    query_used = primary_query
    fallback_used = False

    if len(results) == 0:
        fallback_query = simplificar_fallback(raw_query)
        if fallback_query and fallback_query.lower() != primary_query.lower():
            remaining = deadline - time.monotonic()
            if remaining > 1.0:
                try:
                    fb_results = com_timeout(_hltb_search, fallback_query, timeout=remaining)
                    if fb_results:
                        results = fb_results
                        query_used = fallback_query
                        fallback_used = True
                except Exception as e:
                    app.logger.warning("Fallback HLTB falhou para '%s': %s", fallback_query, e)

    ano_alvo = extrair_ano_consulta(raw_query)
    ranked = []
    for entry in results:
        sort_score, public_sim = calcular_similaridade(query_used, entry, ano_alvo=ano_alvo)
        ranked.append((sort_score, public_sim, entry))
    ranked.sort(key=lambda item: item[0], reverse=True)

    return jsonify({
        "results": [serialize(entry, similarity=sim) for _, sim, entry in ranked[:MAX_RESULTS]],
        "query_original": raw_query,
        "query_used": query_used,
        "fallback_used": fallback_used,
    })


@app.route('/howlongtobeat/search', methods=['GET'])
def search_games_query():
    """Busca por título via query string (?q=...) — segura para barras e caracteres especiais."""
    return _executar_busca(request.args.get('q', ''))


@app.route('/howlongtobeat/search/<path:query>', methods=['GET'])
def search_games(query):
    """Busca por título via path (mantida por retrocompatibilidade; usa <path:> para aceitar '/')."""
    return _executar_busca(query)


@app.route('/howlongtobeat/game/<int:game_id>', methods=['GET'])
def game_by_id(game_id):
    """Busca exata por id do HLTB — usado pelo escape hatch de colar link/id."""
    try:
        entry = com_timeout(HowLongToBeat().search_from_id, game_id)
        if entry is None:
            return jsonify({"error": f"Jogo com id {game_id} não encontrado"}), 404
        return jsonify(serialize(entry))
    except Exception as e:
        return falha_upstream(e)


if __name__ == '__main__':
    app.run(debug=True)
