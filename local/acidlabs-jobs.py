"""Acid Labs jobs parser for career-ops' local-parser provider (jobs-json-v1 on stdout).

https://acidlabs.com/en/jobs is a server-rendered listing, paged as /en/jobs/page/<n>.
Only acidlabs.com is contacted, with no credentials. lib/job-alert-jd.py reads the
description of each job URL emitted here. The listing shows no posting date.

acidlabs.com accepts only TLS 1.3. The python3 a scheduled scan finds first is the
one macOS ships, built on LibreSSL 2.8, which cannot speak it: there the script
hands over to the project's .venv-linkedin interpreter.

Usage: python3 local/acidlabs-jobs.py
"""

import html
import json
import os
import re
import ssl
import sys
import urllib.parse
import urllib.request
from pathlib import Path

HOST = "acidlabs.com"
LISTING = f"https://{HOST}/en/jobs"
CARD = re.compile(r'<a[^>]*href="(/en/jobs/[a-z0-9-]+-\d+)"[^>]*>(.*?)</a>', re.S)
MAX_PAGES = 10
VENV_PYTHON = Path(__file__).resolve().parent.parent / ".venv-linkedin/bin/python"


def capable_interpreter(has_tls13=ssl.HAS_TLSv1_3, candidate=VENV_PYTHON, current=sys.executable):
    """The interpreter to hand over to, or None when this one is the one to use."""
    if has_tls13 or not candidate.exists() or os.path.samefile(candidate, current):
        return None
    return str(candidate)


def clean(fragment):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", fragment))).strip()


def parse_cards(markup):
    jobs = []
    for path, body in CARD.findall(markup):
        title = re.search(r"<h3[^>]*>(.*?)</h3>", body, re.S)
        if not title or not clean(title.group(1)):
            continue
        place = re.search(r'<div class="text-muted[^"]*">\s*<span>(.*?)</span>', body, re.S)
        jobs.append({
            "title": clean(title.group(1)),
            "url": f"https://{HOST}{path}",
            # "LATAM | hybrid" on the page.
            "location": clean(place.group(1)).replace(" | ", ", ") if place else "",
        })
    return jobs


def fetch(url):
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (compatible; career-ops personal job alerts)"})
    with urllib.request.urlopen(request, timeout=30) as response:
        if urllib.parse.urlsplit(response.url).hostname != HOST:
            raise ValueError("redirect_not_allowed")
        return response.read(2_000_000).decode("utf-8", "replace")


def main():
    jobs = {}
    try:
        for page in range(1, MAX_PAGES + 1):
            found = parse_cards(fetch(LISTING if page == 1 else f"{LISTING}/page/{page}"))
            new = [job for job in found if job["url"] not in jobs]
            for job in new:
                jobs[job["url"]] = job
            if not new:
                break
    except (OSError, ValueError) as error:
        print(json.dumps({"event": "listing_error", "error": type(error).__name__, "jobs_read": len(jobs)}), file=sys.stderr)
        if not jobs:
            return 1
    print(json.dumps({"jobs": list(jobs.values())}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    other = capable_interpreter()
    if other:
        os.execv(other, [other, os.path.abspath(__file__), *sys.argv[1:]])
    sys.exit(main())
