import importlib.util
import json
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("job_alert_jd", Path(__file__).parents[1] / "lib/job-alert-jd.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class DescriptionTests(unittest.TestCase):
    def test_linkedin_requires_description_not_a_login_page(self):
        self.assertIsNone(module.extract_description('<h1>Frontend Engineer</h1><div>Sign in</div>', 'linkedin'))
        text = 'React requerido. Remoto desde Chile. ' * 15
        html = f'<div class="description__text">{text}<script>malicious()</script></div>'
        result = module.extract_description(html, 'linkedin')
        self.assertIn('React requerido', result)
        self.assertNotIn('malicious()', result)

    def test_getonboard_extracts_requirements_and_remote_policy(self):
        text = 'Experiencia obligatoria en Angular. ' * 15
        html = f'<div id="right-col"><h1>Frontend</h1><div class="gb-rich-txt">{text}</div><div><h2>Remote work policy</h2><p>Solo Chile. Híbrido 4 días.</p></div><aside>React opcional en otra oferta</aside></div>'
        result = module.extract_description(html, 'getonbrd')
        self.assertIn('Angular', result)
        self.assertIn('Híbrido 4 días', result)
        self.assertNotIn('otra oferta', result)

    def test_getonboard_layout_without_right_col_uses_json_ld_and_keeps_remote_policy(self):
        text = 'Requisitos: React, TypeScript y Node.js. ' * 12
        html = ('<script type="application/ld+json">{"@type": "JobPosting", "title": "Full Stack", "description": "<p>%s</p>"}</script>'
                '<main><h1>Full Stack</h1><section><h2>Remote work policy</h2><div><p>Hybrid</p><p>Partly at the office in Santiago.</p></div></section>'
                '<section><h2>Similar jobs</h2><p>Otra oferta remota</p></section></main>') % text
        result = module.extract_description(html, 'getonbrd')
        self.assertIn('Requisitos: React', result)
        self.assertIn('Partly at the office in Santiago.', result)
        self.assertNotIn('Otra oferta remota', result)

    def test_rankmi_job_offer_json_keeps_modality_and_requirements(self):
        body = json.dumps({
            "title": "Frontend Engineer", "commune": "Las Condes", "city": "Santiago", "country": "Chile", "modality": 3,
            "job_disponibility": {"description": "Jornada Completa"},
            "description": "<p>Construimos productos para cl&iacute;nicas. " + "Trabajo en equipo. " * 15 + "</p>",
            "requirements": "<ul><li>React y TypeScript</li></ul>",
        })
        result = module.extract_description(body, 'rankmi')
        self.assertIn('Ubicación: Las Condes, Santiago, Chile', result)
        self.assertIn('Modalidad: Híbrido (mixto)', result)
        self.assertIn('productos para clínicas', result)
        self.assertIn('React y TypeScript', result)
        self.assertIsNone(module.extract_description('<html>Rankmi ATS</html>', 'rankmi'))

    def test_tecla_job_json_keeps_salary_eligible_countries_and_skills(self):
        job = {
            "status": "active", "name": "Product Engineer", "seniorityName": "Sr. Product Engineer",
            "minSalary": 25, "maxSalary": 40, "salaryType": "hourly", "commitment": {"name": "Full-Time"},
            "countries": [{"name": "Argentina"}, {"name": "Chile"}], "excludedCountries": [{"name": "United States"}],
            "requiredSkills": [{"skill": {"name": "TypeScript"}}, {"skill": {"name": "AWS"}}], "optionalSkills": [],
            "description": "<p>Along with our partner, we&rsquo;re looking for a Product Engineer. " + "You ship across the stack. " * 15 + "</p>",
            "benefits": "<ul><li>7 days of paid vacation per year.</li></ul>",
        }
        result = module.extract_description(json.dumps({"success": True, "data": {"job": job}}), 'tecla')
        self.assertIn('Sr. Product Engineer', result)
        self.assertIn('Sueldo publicado: $25 - $40 por hora', result)
        self.assertIn('Jornada: Full-Time', result)
        self.assertIn('Países elegibles: Argentina, Chile', result)
        self.assertIn('Países excluidos: United States', result)
        self.assertIn('Habilidades requeridas: TypeScript, AWS', result)
        self.assertIn('we’re looking for a Product Engineer', result)
        self.assertIn('7 days of paid vacation', result)
        closed = json.dumps({"success": True, "data": {"job": {**job, "status": "closed"}}})
        self.assertIsNone(module.extract_description(closed, 'tecla'))
        self.assertIsNone(module.extract_description('{"success": false, "data": {"error": "x"}}', 'tecla'))
        self.assertIsNone(module.extract_description('<html>TECLA</html>', 'tecla'))
        for url in ['https://app.tecla.io/job?id=1&next=//evil.example', 'https://app.tecla.io/jobs?id=3445', 'https://app.tecla.io.evil.example/job?id=3445']:
            with self.assertRaises(ValueError):
                module.fetch_description(url)

    def test_company_boards_are_read_from_their_public_posting(self):
        job = {"title": "Senior Frontend Engineer", "company_name": "Topsort", "location": {"name": "Santiago, Chile"},
               "content": "&lt;p&gt;You will build React interfaces. " + "TypeScript every day. " * 20 + "&lt;/p&gt;"}
        result = module.extract_description(json.dumps(job), 'greenhouse')
        self.assertIn('Senior Frontend Engineer', result)
        self.assertIn('Empresa: Topsort', result)
        self.assertIn('Ubicación: Santiago, Chile', result)
        self.assertIn('You will build React interfaces.', result)
        self.assertNotIn('<p>', result)
        self.assertIsNone(module.extract_description('<html>Not found</html>', 'greenhouse'))
        target = module.company_board_target
        self.assertEqual(target('job-boards.greenhouse.io', '/topsort/jobs/5510526008'),
                         ('https://boards-api.greenhouse.io/v1/boards/topsort/jobs/5510526008', 'greenhouse'))
        self.assertEqual(target('tekton-labs.breezy.hr', '/p/d84b93d14f84-devops-engineer'), ('https://tekton-labs.breezy.hr/p/d84b93d14f84-devops-engineer', 'json-ld'))
        self.assertEqual(target('imagemaker.pinpointhq.com', '/en/postings/86d2ab0d')[1], 'json-ld')
        for host, path in [('job-boards.greenhouse.io', '/topsort'), ('job-boards.greenhouse.io', '/topsort/jobs/../x'),
                           ('evil.example', '/topsort/jobs/123456'), ('breezy.hr', '/p/x'), ('a.b.breezy.hr', '/p/x'), ('x.breezy.hr.evil.example', '/p/x')]:
            self.assertIsNone(target(host, path))

    def test_single_element_boards_keep_the_posting_and_drop_the_application_form(self):
        text = 'Buscamos experiencia en React, Next.js y Node.js. ' * 10
        acid = f'<nav>Blog</nav><main><h1>Senior Frontend Developer</h1><p>{text}</p><form>Adjunta tu CV</form></main><footer>Contacto</footer>'
        result = module.extract_description(acid, 'acidlabs')
        self.assertIn('Senior Frontend Developer', result)
        self.assertNotIn('Adjunta tu CV', result)
        self.assertNotIn('Contacto', result)
        pandape = f'<div class="vacancy-detail main-wrapper"><h1>Desarrollador Fullstack</h1><div id="detail">Remoto</div><p>{text}</p></div><div>Otras ofertas</div>'
        result = module.extract_description(pandape, 'pandape')
        self.assertIn('Remoto', result)
        self.assertNotIn('Otras ofertas', result)
        self.assertIsNone(module.extract_description('<div>Error</div>', 'pandape'))

    def test_thin_content_and_unsupported_urls_are_rejected(self):
        self.assertIsNone(module.extract_description('<div id="right-col">Apply now</div>', 'getonbrd'))
        for url in ['https://evil.example/jobs/123', 'http://www.linkedin.com/jobs/view/123', 'https://user:pass@www.linkedin.com/jobs/view/123']:
            with self.assertRaises(ValueError):
                module.fetch_description(url)


    def test_json_ld_job_posting_tolerates_raw_newlines_and_keeps_eligibility(self):
        body = 'Senior React engineer. TypeScript required. ' * 12
        html = ('<script type="application/ld+json">{"@context": "http://schema.org", "@type": "JobPosting", '
                '"title": "Frontend Engineer", "hiringOrganization": {"name": "Acme"}, '
                '"applicantLocationRequirements": [{"@type": "Country", "name": "Chile"}], '
                '"description": "&lt;p&gt;' + body + '\nline two&lt;/p&gt;"}</script>')
        result = module.extract_description(html, 'json-ld')
        self.assertIn('Empresa: Acme', result)
        self.assertIn('Elegibilidad remota: Chile', result)
        self.assertIn('TypeScript required', result)
        self.assertNotIn('<p>', result)
        self.assertIsNone(module.extract_description('<script type="application/ld+json">{"@type": "Organization"}</script>', 'json-ld'))

    def test_indeed_reads_the_scan_cache_and_rejects_malformed_keys(self):
        import json, tempfile
        url = 'https://cl.indeed.com/viewjob?jk=17491af3810d06d4'
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / 'descriptions.json'
            cache.write_text(json.dumps({url: {'text': 'React y Node en Chile. ' * 20, 'saved_at': 0}}), encoding='utf-8')
            original = module.INDEED_CACHE
            module.INDEED_CACHE = cache
            try:
                self.assertIn('React y Node', module.fetch_description(url)['text'])
                with self.assertRaises(ValueError):
                    module.fetch_description('https://cl.indeed.com/viewjob?jk=00000000000000ff')
                with self.assertRaises(ValueError):
                    module.fetch_description('https://cl.indeed.com/viewjob?jk=../../etc')
            finally:
                module.INDEED_CACHE = original

    def test_only_an_http_429_counts_as_a_rate_limit(self):
        def http_error(status):
            response = module.requests.Response()
            response.status_code = status
            return module.requests.HTTPError(response=response)

        self.assertTrue(module.rate_limited(http_error(429)))
        self.assertFalse(module.rate_limited(http_error(404)))
        self.assertFalse(module.rate_limited(ValueError("description_unavailable")))
        self.assertFalse(module.rate_limited(module.requests.ConnectionError()))

    def test_linkedin_postings_are_read_through_curl(self):
        import os
        import stat
        import tempfile

        description = '<div class="description__text">' + 'Build accessible React interfaces with the product team. ' * 12 + '</div>'
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory) / 'curl'
            log = Path(directory) / 'arguments'
            # A stand-in for curl: 429 for one posting, a redirect off LinkedIn for another, the posting otherwise.
            fake.write_text(f"""#!/bin/sh
echo "$*" | tr '\\n' ' ' >> "{log}"
echo >> "{log}"
for last; do :; done
case "$last" in
  */jobPosting/429) printf '429\\n' >&2 ;;
  */jobPosting/302) printf '302\\nhttps://evil.example/login' >&2 ;;
  *) printf '%s' '<h1>Frontend Engineer</h1>{description}'; printf '200\\n' >&2 ;;
esac
""")
            fake.chmod(fake.stat().st_mode | stat.S_IEXEC)
            original = module.CURL
            module.CURL = str(fake)
            try:
                result = module.fetch_description('https://www.linkedin.com/jobs/view/123456')
                self.assertIn('accessible React interfaces', result['text'])
                self.assertEqual(result['retrieved_at_url'], 'https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/123456')
                arguments = log.read_text()
                self.assertTrue(arguments.startswith('-q '))
                self.assertIn('--noproxy *', arguments)
                self.assertNotIn('Mozilla', arguments)
                with self.assertRaises(module.requests.HTTPError) as refused:
                    module.fetch_description('https://www.linkedin.com/jobs/view/429')
                self.assertTrue(module.rate_limited(refused.exception))
                with self.assertRaisesRegex(ValueError, 'redirect_not_allowed'):
                    module.fetch_description('https://www.linkedin.com/jobs/view/302')
            finally:
                module.CURL = original


if __name__ == '__main__':
    unittest.main()
