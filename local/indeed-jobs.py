"""Indeed Chile parser for career-ops' local-parser provider (jobs-json-v1 on stdout).

portals.yml runs it with the system `python3`; it re-executes itself with the
JobSpy environment already installed for the LinkedIn scan (.venv-linkedin).
Only POST requests to apis.indeed.com are allowed, the same guard idea as
lib/linkedin/search.py. Indeed's job pages answer 401 to scripts, so each
description is cached here at scan time for lib/job-alert-jd.py to read.

Usage: python3 local/indeed-jobs.py "frontend" "full stack" ...
"""

import json
import os
import random
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VENV_PYTHON = ROOT / ".venv-linkedin" / "bin" / "python"
if Path(sys.prefix).resolve() != (ROOT / ".venv-linkedin").resolve():
    os.execv(str(VENV_PYTHON), [str(VENV_PYTHON), "-I", str(Path(__file__).resolve()), *sys.argv[1:]])

from contextlib import redirect_stdout  # noqa: E402
from urllib.parse import urlsplit  # noqa: E402

import requests  # noqa: E402
from jobspy import scrape_jobs  # noqa: E402

DATA_ROOT = Path(os.environ.get("CAREER_OPS_ROOT") or ROOT)
CACHE = DATA_ROOT / "data" / "parser-output" / "indeed" / "descriptions.json"
CACHE_DAYS = 45
HOURS_OLD = 72
RESULTS_PER_QUERY = 50
MAX_REQUESTS = 40
original_request = requests.Session.request
request_count = 0


def guarded_request(session, method, url, *args, **kwargs):
    global request_count
    session.trust_env = False
    request_count += 1
    if method.upper() != "POST" or urlsplit(url).hostname != "apis.indeed.com" or request_count > MAX_REQUESTS:
        raise RuntimeError("request_blocked")
    kwargs.setdefault("timeout", 30)
    return original_request(session, method, url, *args, **kwargs)


def clean(value):
    if value is None or isinstance(value, float) and value != value:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


def main(terms):
    if not terms:
        print("usage: indeed-jobs.py TERM [TERM...]", file=sys.stderr)
        return 2
    try:
        cache = json.loads(CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        cache = {}
    cutoff = time.time() - CACHE_DAYS * 86400
    cache = {key: value for key, value in cache.items() if value.get("saved_at", 0) >= cutoff}
    jobs = {}
    requests.Session.request = guarded_request
    try:
        for position, term in enumerate(terms):
            if position:
                time.sleep(random.uniform(3, 8))
            with redirect_stdout(sys.stderr):
                frame = scrape_jobs(site_name=["indeed"], search_term=term, location="Chile", country_indeed="chile",
                                    results_wanted=RESULTS_PER_QUERY, hours_old=HOURS_OLD, verbose=0)
            if getattr(frame, "attrs", {}).get("errors"):
                print(json.dumps({"event": "query_error", "term": term}), file=sys.stderr)
                continue
            for row in frame.to_dict(orient="records"):
                url = clean(row.get("job_url"))
                if not url or urlsplit(url).hostname != "cl.indeed.com":
                    continue
                jobs[url] = {"title": clean(row.get("title")), "url": url, "company": clean(row.get("company")),
                             "location": clean(row.get("location")), "date_posted": clean(row.get("date_posted"))}
                description = clean(row.get("description"))
                if description:
                    cache[url] = {"text": description[:40_000], "saved_at": time.time()}
    finally:
        requests.Session.request = original_request
    CACHE.parent.mkdir(parents=True, exist_ok=True)
    temporary = CACHE.with_suffix(".tmp")
    temporary.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    temporary.replace(CACHE)
    print(json.dumps({"jobs": [job for job in jobs.values() if job["title"]]}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
