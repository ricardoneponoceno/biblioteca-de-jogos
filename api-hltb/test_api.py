import concurrent.futures
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import api as hltb_api


def make_entry(game_id, name, year=None, alias=None, main_story=10.0, main_extra=15.0, completionist=25.0):
    return SimpleNamespace(
        game_id=game_id,
        game_name=name,
        game_alias=alias,
        release_world=year,
        game_image_url=f"https://howlongtobeat.com/games/{game_id}.jpg",
        similarity=0.0,
        main_story=main_story,
        main_extra=main_extra,
        completionist=completionist,
    )


class NormalizacaoTests(unittest.TestCase):
    def test_sanitizar_consulta_remove_marcas_e_separadores(self):
        self.assertEqual(hltb_api.sanitizar_consulta("Batman™: Arkham Knight"), "Batman Arkham Knight")
        self.assertEqual(hltb_api.sanitizar_consulta("NieR:Automata™"), "NieR Automata")
        self.assertEqual(hltb_api.sanitizar_consulta("The Witcher® 3: Wild Hunt"), "The Witcher 3 Wild Hunt")
        self.assertEqual(hltb_api.sanitizar_consulta("The Witcher 3 - Wild Hunt"), "The Witcher 3 Wild Hunt")
        self.assertEqual(hltb_api.sanitizar_consulta("God of War — Ragnarök"), "God of War Ragnarök")
        self.assertEqual(hltb_api.sanitizar_consulta("Steins;Gate"), "Steins Gate")
        self.assertEqual(hltb_api.sanitizar_consulta("Fate/stay night"), "Fate stay night")
        self.assertEqual(hltb_api.sanitizar_consulta("Guilty Gear -Strive-"), "Guilty Gear Strive")
        self.assertEqual(hltb_api.sanitizar_consulta("Tom Clancy’s Rainbow Six® Siege"), "Tom Clancy's Rainbow Six Siege")
        self.assertEqual(hltb_api.sanitizar_consulta("HADES"), "HADES")
        self.assertEqual(hltb_api.sanitizar_consulta("™: - /"), "")

    def test_simplificar_fallback_remove_parenteses_sufixos_e_acentos(self):
        self.assertEqual(hltb_api.simplificar_fallback("Resident Evil 4 (2023)"), "Resident Evil 4")
        self.assertEqual(
            hltb_api.simplificar_fallback("The Witcher® 3: Wild Hunt - Game of the Year Edition"),
            "The Witcher 3 Wild Hunt",
        )
        self.assertEqual(
            hltb_api.simplificar_fallback("Ori and the Blind Forest: Definitive Edition"),
            "Ori and the Blind Forest",
        )
        self.assertEqual(
            hltb_api.simplificar_fallback("Death Stranding Director's Cut"),
            "Death Stranding",
        )
        self.assertEqual(hltb_api.simplificar_fallback("Ōkami HD"), "Okami")
        self.assertEqual(hltb_api.simplificar_fallback("Pokémon Scarlet"), "Pokemon Scarlet")
        self.assertEqual(hltb_api.simplificar_fallback("Cyberpunk 2077"), "Cyberpunk 2077")
        self.assertEqual(hltb_api.simplificar_fallback("Final Fantasy VII Remake"), "Final Fantasy VII Remake")
        # Nunca deve zerar se o título inteiro coincidir com um sufixo
        self.assertEqual(hltb_api.simplificar_fallback("Ultimate Edition"), "Ultimate Edition")

    def test_extrair_ano_consulta(self):
        self.assertEqual(hltb_api.extrair_ano_consulta("Resident Evil 4 (2023)"), 2023)
        self.assertEqual(hltb_api.extrair_ano_consulta("DOOM [1993]"), 1993)
        self.assertIsNone(hltb_api.extrair_ano_consulta("Cyberpunk 2077"))
        self.assertIsNone(hltb_api.extrair_ano_consulta("Portal 2"))


class SearchEndpointTests(unittest.TestCase):
    def setUp(self):
        hltb_api._rate_buckets.clear()
        self.client = hltb_api.app.test_client()

    def test_uppercase_retorna_ordenado_com_match_exato_no_topo(self):
        mock_entries = [
            make_entry(2, "Shades of Black", 2020),
            make_entry(3, "Hades II", 2024),
            make_entry(1, "Hades", 2020),
        ]
        with patch.object(hltb_api, "_hltb_search", return_value=mock_entries) as mock_search:
            resp = self.client.get("/howlongtobeat/search?q=HADES")

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        mock_search.assert_called_once_with("HADES")
        self.assertFalse(data["fallback_used"])
        self.assertEqual(data["query_used"], "HADES")
        self.assertEqual(data["results"][0]["name"], "Hades")
        self.assertEqual(data["results"][0]["similarity"], 1.0)

    def test_sanitizacao_nivel_1_evita_fallback_quando_encontra(self):
        mock_entries = [
            make_entry(10, "Batman: Arkham Knight - Premium Edition", 2015),
            make_entry(11, "Batman: Arkham Knight", 2015),
        ]
        with patch.object(hltb_api, "_hltb_search", return_value=mock_entries) as mock_search:
            resp = self.client.get("/howlongtobeat/search", query_string={"q": "Batman™: Arkham Knight"})

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        mock_search.assert_called_once_with("Batman Arkham Knight")
        self.assertFalse(data["fallback_used"])
        self.assertEqual(data["results"][0]["name"], "Batman: Arkham Knight")

    def test_barra_no_titulo_via_query_param_e_via_path(self):
        mock_entries = [make_entry(20, "Fate/stay night", 2004)]
        with patch.object(hltb_api, "_hltb_search", return_value=mock_entries) as mock_search:
            resp_q = self.client.get("/howlongtobeat/search", query_string={"q": "Fate/stay night"})
            resp_path = self.client.get("/howlongtobeat/search/Fate/stay%20night")

        self.assertEqual(resp_q.status_code, 200)
        self.assertEqual(resp_path.status_code, 200)
        self.assertEqual(resp_q.get_json()["results"][0]["name"], "Fate/stay night")
        self.assertEqual(resp_path.get_json()["results"][0]["name"], "Fate/stay night")
        self.assertEqual(mock_search.call_count, 2)

    def test_fallback_nivel_2_com_desempate_por_ano_no_titulo(self):
        mock_entries = [
            make_entry(101, "Resident Evil 4", 2005),
            make_entry(102, "Resident Evil 4", 2023),
            make_entry(103, "Resident Evil 4: Separate Ways", 2023),
        ]

        def fake_search(termo):
            if "(2023)" in termo:
                return []
            return mock_entries

        with patch.object(hltb_api, "_hltb_search", side_effect=fake_search) as mock_search:
            resp = self.client.get("/howlongtobeat/search", query_string={"q": "Resident Evil 4 (2023)"})

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertEqual(mock_search.call_count, 2)
        self.assertTrue(data["fallback_used"])
        self.assertEqual(data["query_used"], "Resident Evil 4")
        self.assertEqual(data["results"][0]["hltb_id"], 102)
        self.assertEqual(data["results"][0]["year"], 2023)
        self.assertEqual(data["results"][1]["hltb_id"], 101)

    def test_nao_dispara_fallback_quando_query_ja_esta_simplificada(self):
        with patch.object(hltb_api, "_hltb_search", return_value=[]) as mock_search:
            resp = self.client.get("/howlongtobeat/search", query_string={"q": "Jogo Inexistente"})

        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        mock_search.assert_called_once_with("Jogo Inexistente")
        self.assertFalse(data["fallback_used"])
        self.assertEqual(data["results"], [])

    def test_upstream_none_retorna_502_sem_disparar_fallback(self):
        with patch.object(hltb_api, "_hltb_search", return_value=None) as mock_search:
            resp = self.client.get("/howlongtobeat/search", query_string={"q": "Resident Evil 4 (2023)"})

        self.assertEqual(resp.status_code, 502)
        mock_search.assert_called_once()

    def test_upstream_timeout_retorna_504(self):
        with patch.object(hltb_api, "com_timeout", side_effect=concurrent.futures.TimeoutError()):
            resp = self.client.get("/howlongtobeat/search", query_string={"q": "Hades"})

        self.assertEqual(resp.status_code, 504)
        self.assertIn("error", resp.get_json())

    def test_query_vazia_retorna_400_e_so_simbolos_retorna_lista_vazia(self):
        resp_empty = self.client.get("/howlongtobeat/search?q=%20%20")
        self.assertEqual(resp_empty.status_code, 400)

        with patch.object(hltb_api, "_hltb_search") as mock_search:
            resp_sym = self.client.get("/howlongtobeat/search", query_string={"q": "™: -"})
        self.assertEqual(resp_sym.status_code, 200)
        self.assertEqual(resp_sym.get_json()["results"], [])
        mock_search.assert_not_called()

    def test_hltb_search_envia_minusculas_e_case_insensitive_para_lib(self):
        with patch.object(hltb_api, "HowLongToBeat") as mock_cls:
            mock_cls.return_value.search.return_value = []
            hltb_api._hltb_search("DOOM ETERNAL")
            mock_cls.assert_called_once_with(input_minimum_similarity=0.0)
            mock_cls.return_value.search.assert_called_once_with(
                "doom eternal",
                similarity_case_sensitive=False,
            )


if __name__ == "__main__":
    unittest.main()
