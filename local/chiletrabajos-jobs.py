"""Chiletrabajos parser for career-ops' local-parser provider (jobs-json-v1 on stdout).

https://www.chiletrabajos.cl/encuentra-un-empleo is a server-rendered search: `2` is
the keyword and `fecha=2` keeps postings since yesterday, thirty per page. One request
per search term. Only www.chiletrabajos.cl is contacted, with no credentials; its
robots.txt allows the search and the job pages. lib/job-alert-jd.py reads the
description of each job URL emitted here from the page's JSON-LD.

Usage: python3 local/chiletrabajos-jobs.py TERM [TERM...]
"""

import datetime
import html
import json
import re
import sys
import urllib.parse
import urllib.request

HOST = "www.chiletrabajos.cl"
SEARCH = f"https://{HOST}/encuentra-un-empleo"
SINCE_YESTERDAY = "2"
MAX_TERMS = 8
MONTHS = {name: number for number, name in enumerate(
    ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"], start=1)}
CARD = re.compile(r'<div class="job-item\b.*?(?=<div class="job-item\b|\Z)', re.S)
JOB_URL = re.compile(rf'href="(https://{re.escape(HOST)}/trabajo/[a-z0-9-]+-\d+)"[^>]*>(.*?)</a>', re.S)


def clean(fragment):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", fragment))).strip()


def posted_date(label):
    match = re.search(r"(\d{1,2}) de\s+([a-záéíóú]+) de (\d{4})", label.lower())
    if not match or match.group(2) not in MONTHS:
        return None
    try:
        return datetime.date(int(match.group(3)), MONTHS[match.group(2)], int(match.group(1))).isoformat()
    except ValueError:
        return None


def parse_cards(markup):
    jobs = []
    for card in CARD.findall(markup):
        link = JOB_URL.search(card)
        # The listing cuts long titles with an ellipsis; the job page has the whole one.
        title = clean(link.group(2)).rstrip("…").rstrip(" /–-") if link else ""
        if not title:
            continue
        meta = re.search(r'<h3 class="meta">(.*?)</h3>', card, re.S)
        company, _, city = (clean(meta.group(1)) if meta else "").rpartition(",")
        job = {"title": title, "url": link.group(1), "location": ", ".join(part for part in (city.strip(), "Chile") if part)}
        if company.strip():
            job["company"] = company.strip()
        date = re.search(r'fa-calendar"></i>([^<]*)<', card)
        if date and posted_date(date.group(1)):
            job["date_posted"] = posted_date(date.group(1))
        jobs.append(job)
    return jobs


def fetch(term):
    query = urllib.parse.urlencode({"2": term, "13": "", "fecha": SINCE_YESTERDAY})
    request = urllib.request.Request(f"{SEARCH}?{query}", headers={"User-Agent": "Mozilla/5.0 (compatible; career-ops personal job alerts)"})
    with urllib.request.urlopen(request, timeout=30) as response:
        if urllib.parse.urlsplit(response.url).hostname != HOST:
            raise ValueError("redirect_not_allowed")
        return response.read(2_000_000).decode("utf-8", "replace")


def main(terms):
    terms = [term.strip() for term in terms if term.strip()]
    if not 1 <= len(terms) <= MAX_TERMS or any(len(term) > 80 for term in terms):
        print(f"Uso: python3 local/chiletrabajos-jobs.py TERM [TERM...] (hasta {MAX_TERMS})", file=sys.stderr)
        return 2
    jobs = {}
    failed = 0
    for term in terms:
        try:
            for job in parse_cards(fetch(term)):
                jobs.setdefault(job["url"], job)
        except (OSError, ValueError) as error:
            failed += 1
            print(json.dumps({"event": "search_error", "term": term, "error": type(error).__name__}), file=sys.stderr)
    if failed == len(terms):
        return 1
    print(json.dumps({"jobs": list(jobs.values())}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
