import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("rankmi_jobs", Path(__file__).parents[1] / "local/rankmi-jobs.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class RankmiParserTests(unittest.TestCase):
    def test_only_rankmi_portal_urls_are_accepted(self):
        self.assertEqual(module.parse_portal("https://ats.rankmi.com/tenants/c7244f67e4a148fa/organizations/healthatom"),
                         ("c7244f67e4a148fa", "healthatom"))
        for url in ("https://ats.rankmi.com.evil.example/tenants/c7244f67e4a148fa/organizations/x",
                    "http://ats.rankmi.com/tenants/c7244f67e4a148fa/organizations/x",
                    "https://ats.rankmi.com/tenants/../organizations/x"):
            with self.assertRaises(ValueError):
                module.parse_portal(url)

    def test_a_posting_becomes_a_job_with_its_public_url_place_and_date(self):
        job = module.to_job({
            "title": " Frontend Engineer ", "token": "BB95DC6293", "modality": 2,
            "long_location": "Las Condes, Santiago, Chile", "postulation_date": "2026-12-01T12:57:55.275Z",
            "organization": {"name": "Healthatom"},
        }, "c7244f67e4a148fa", "healthatom")
        self.assertEqual(job, {
            "title": "Frontend Engineer",
            "url": "https://ats.rankmi.com/tenants/c7244f67e4a148fa/job_offer/BB95DC6293",
            "company": "Healthatom", "location": "Las Condes, Santiago, Chile, Remoto", "date_posted": "2026-12-01",
        })

    def test_postings_without_a_title_or_with_an_odd_token_are_dropped(self):
        self.assertIsNone(module.to_job({"title": "", "token": "BB95DC6293"}, "c7244f67e4a148fa", "x"))
        self.assertIsNone(module.to_job({"title": "Dev", "token": "../admin"}, "c7244f67e4a148fa", "x"))


if __name__ == "__main__":
    unittest.main()
