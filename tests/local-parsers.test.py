import datetime
import importlib.util
import unittest
from pathlib import Path


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), Path(__file__).parents[1] / f"local/{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pandape = load("pandape-jobs")
acidlabs = load("acidlabs-jobs")
chiletrabajos = load("chiletrabajos-jobs")

PANDAPE_CARD = '''<a target="_blank" class="card card-vacancy mb-20" href="/Detail/14228034">
<div class="card-body p-20"><h3 class="link" title="Desarrollador Fullstack Node.js / React">Desarrollador Fullstack Node.js / React</h3>
<div class="vacancy-detail"><div class="d-flex">
<div class="align-middle"><div class="icon-container"><i class="icon icon-location-pin-1"></i> </div> Santiago - Las condes </div>
<div class="align-middle"><div class="icon-container"><i class="icon icon-user-with-headphones"></i> </div> Remoto </div>
</div><div class="vacancy-date font-sm">29 dic.</div></div></div></a>'''


class PandapeTests(unittest.TestCase):
    def test_a_card_becomes_a_job_with_city_country_modality_and_date(self):
        jobs = pandape.parse_cards(PANDAPE_CARD, "https://acme.pandape.computrabajo.com", "Chile", datetime.date(2026, 12, 30))
        self.assertEqual(jobs, [{
            "title": "Desarrollador Fullstack Node.js / React",
            "url": "https://acme.pandape.computrabajo.com/Detail/14228034",
            "location": "Santiago - Las condes, Chile, Remoto", "date_posted": "2026-12-29",
        }])

    def test_a_date_without_year_never_lands_in_the_future(self):
        self.assertEqual(pandape.posted_date("29 dic.", datetime.date(2027, 1, 3)), "2026-12-29")
        self.assertEqual(pandape.posted_date("2 ene.", datetime.date(2027, 1, 3)), "2027-01-02")
        self.assertIsNone(pandape.posted_date("ayer", datetime.date(2027, 1, 3)))

    def test_only_pandape_microsites_are_accepted(self):
        self.assertTrue(pandape.MICROSITE.fullmatch("https://kibernum-chile.pandape.computrabajo.com"))
        self.assertIsNone(pandape.MICROSITE.fullmatch("https://kibernum.pandape.computrabajo.com.evil.example"))
        self.assertIsNone(pandape.MICROSITE.fullmatch("http://kibernum-chile.pandape.computrabajo.com"))


class AcidLabsTests(unittest.TestCase):
    def test_listing_cards_become_jobs_and_other_links_are_ignored(self):
        markup = '''<a href="/en/jobs">All</a><a href="/en/jobs/page/2">2</a>
<a draggable="false" href="/en/jobs/cgm1210-senior-frontend-developer-next-js-5250" class="text-reset"><div class="card-body">
<h3>(CGM1210) Senior Frontend Developer | Next.js</h3><h5><span>1</span> open positions</h5>
<div class="text-muted mb16"> <span>LATAM | hybrid</span> </div></div></a>'''
        self.assertEqual(acidlabs.parse_cards(markup), [{
            "title": "(CGM1210) Senior Frontend Developer | Next.js",
            "url": "https://acidlabs.com/en/jobs/cgm1210-senior-frontend-developer-next-js-5250",
            "location": "LATAM, hybrid",
        }])

    def test_a_python_without_tls_1_3_hands_over_to_the_project_one(self):
        # The scheduled scan runs macOS's python3 (LibreSSL 2.8), which acidlabs.com refuses.
        here = Path(__file__)
        self.assertEqual(acidlabs.capable_interpreter(False, here, "/usr/bin/python3"), str(here))
        self.assertIsNone(acidlabs.capable_interpreter(True, here, "/usr/bin/python3"))
        self.assertIsNone(acidlabs.capable_interpreter(False, here.with_name("missing"), "/usr/bin/python3"))
        self.assertIsNone(acidlabs.capable_interpreter(False, here, str(here)), "never hands over to itself")


class ChiletrabajosTests(unittest.TestCase):
    def test_search_cards_become_jobs_with_company_city_and_date(self):
        markup = '''<div class="job-item with-thumb destacado no-hover ">
<h2 class="title overflow-hidden"><a href="https://www.chiletrabajos.cl/trabajo/desarrollador-fullstack-backend-golang-3957864" class="font-weight-bold">Desarrollador Fullstack Backend – Golang /&#8230;</a></h2>
<h3 class="meta"> Haibu solutions, <a href="https://www.chiletrabajos.cl/ciudad/santiago.html">Santiago</a></h3>
<h3 class="meta"><a href='https://www.chiletrabajos.cl/trabajo/desarrollador-fullstack-backend-golang-3957864'><i class="far fa-calendar"></i> 31 de  Diciembre de 2026</a></h3>
<p class="description">En haibu buscamos&#8230; <a href="https://www.chiletrabajos.cl/trabajo/desarrollador-fullstack-backend-golang-3957864" class="ver-mas-btn">Ver m&aacute;s</a></p></div>
<div class="job-item "><h2 class="title"><a href="https://www.chiletrabajos.cl/trabajo/frontend-react-3957001">Frontend React</a></h2>
<h3 class="meta"><a href="https://www.chiletrabajos.cl/ciudad/valparaiso.html">Valparaíso</a></h3></div>
<div class="job-item "><a href="https://www.chiletrabajos.cl/ciudad/santiago.html">Santiago</a></div>'''
        self.assertEqual(chiletrabajos.parse_cards(markup), [
            {"title": "Desarrollador Fullstack Backend – Golang", "url": "https://www.chiletrabajos.cl/trabajo/desarrollador-fullstack-backend-golang-3957864",
             "location": "Santiago, Chile", "company": "Haibu solutions", "date_posted": "2026-12-31"},
            {"title": "Frontend React", "url": "https://www.chiletrabajos.cl/trabajo/frontend-react-3957001", "location": "Valparaíso, Chile"},
        ])

    def test_dates_that_are_not_dates_are_left_out(self):
        self.assertEqual(chiletrabajos.posted_date(" 1 de  Enero de 2027"), "2027-01-01")
        self.assertIsNone(chiletrabajos.posted_date("31 de Febrero de 2027"))
        self.assertIsNone(chiletrabajos.posted_date("Hoy"))


if __name__ == "__main__":
    unittest.main()
