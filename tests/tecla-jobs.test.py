import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("tecla_jobs", Path(__file__).parents[1] / "local/tecla-jobs.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class TeclaParserTests(unittest.TestCase):
    def test_a_posting_becomes_a_remote_job_with_its_public_url_client_and_date(self):
        job = module.to_job({
            "id": 3432, "name": "Fullstack Engineer", "seniorityName": "Sr. Fullstack Engineer", "subtitle": "Backend-leaning",
            "city": "", "state": "", "usaOnly": False, "createdAt": "2026-11-23T15:10:00.123456",
            "company": {"name": "Credo AI"},
        })
        self.assertEqual(job, {
            "title": "Sr. Fullstack Engineer (Backend-leaning)", "url": "https://app.tecla.io/job?id=3432",
            "company": "Credo AI", "location": "Remote", "date_posted": "2026-11-23",
        })

    def test_a_subtitle_already_in_the_title_is_not_repeated(self):
        job = module.to_job({"id": 3431, "seniorityName": "Staff FullStack Engineer (Backend)", "subtitle": "(Backend)"})
        self.assertEqual(job["title"], "Staff FullStack Engineer (Backend)")

    def test_us_only_untitled_and_odd_id_postings_are_dropped(self):
        self.assertIsNone(module.to_job({"id": 3412, "name": "Data Scientist (US only)", "usaOnly": True}))
        self.assertIsNone(module.to_job({"id": 3445, "name": ""}))
        for job_id in ("3445", "../admin", None, True, -1):
            self.assertIsNone(module.to_job({"id": job_id, "name": "Product Engineer"}))


if __name__ == "__main__":
    unittest.main()
