"""Tecla job board parser for career-ops' local-parser provider (jobs-json-v1 on stdout).

Tecla is a recruiting agency that places Latin American talent with US companies.
Its board at app.tecla.io is a JavaScript page backed by a public listing endpoint.
Only api.tecla.io is contacted, with no credentials. lib/job-alert-jd.py reads the
description, salary and eligible countries of each job URL emitted here.

The listing does not say which countries may apply, so every job is emitted as
"Remote" and the description reader carries the country list. Postings flagged as
US-only are left out.

Usage: python3 local/tecla-jobs.py
"""

import json
import re
import sys
import urllib.request
from urllib.parse import urlsplit

HOST = "api.tecla.io"
MAX_PAGES = 10


def to_job(posting):
    job_id = posting.get("id")
    title = str(posting.get("seniorityName") or posting.get("name") or "").strip()
    if not title or not isinstance(job_id, int) or isinstance(job_id, bool) or job_id <= 0 or posting.get("usaOnly"):
        return None
    # The subtitle carries the focus ("Backend-leaning"), which the title filter needs to see.
    subtitle = str(posting.get("subtitle") or "").strip("() ")
    if subtitle and "(" not in title and subtitle.lower() not in title.lower():
        title = f"{title} ({subtitle})"
    company = posting.get("company") if isinstance(posting.get("company"), dict) else {}
    place = [str(posting[key]).strip() for key in ("city", "state") if str(posting.get(key) or "").strip()]
    job = {
        "title": title,
        "url": f"https://app.tecla.io/job?id={job_id}",
        "company": str(company.get("name") or "").strip(),
        "location": ", ".join(["Remote", *place]),
    }
    posted = str(posting.get("createdAt") or "")[:10]
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", posted):
        job["date_posted"] = posted
    return job


def fetch_page(page):
    request = urllib.request.Request(
        f"https://{HOST}/api/jobs/getPublicJobs/?page={page}",
        headers={"Accept": "application/json", "User-Agent": "Mozilla/5.0 (compatible; career-ops personal job alerts)"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        if urlsplit(response.url).hostname != HOST:
            raise ValueError("redirect_not_allowed")
        body = json.loads(response.read(2_000_000))
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict) or not isinstance(data.get("jobs"), list):
        raise ValueError("unexpected_response")
    pagination = data.get("pagination") if isinstance(data.get("pagination"), dict) else {}
    return data["jobs"], pagination.get("countPages")


def main():
    jobs = {}
    try:
        for page in range(1, MAX_PAGES + 1):
            postings, pages = fetch_page(page)
            for posting in postings:
                job = to_job(posting) if isinstance(posting, dict) else None
                if job:
                    jobs[job["url"]] = job
            if not postings or not isinstance(pages, int) or page >= pages:
                break
    except (OSError, ValueError) as error:
        print(json.dumps({"event": "board_error", "error": type(error).__name__}), file=sys.stderr)
        return 1
    print(json.dumps({"jobs": list(jobs.values())}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
