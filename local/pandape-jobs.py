"""Pandapé career-microsite parser for career-ops' local-parser provider (jobs-json-v1 on stdout).

A company's Pandapé microsite (https://<company>.pandape.computrabajo.com) renders the
first 20 vacancies in the page and serves the rest through its own "load more" request.
Only that microsite is contacted, with no credentials. lib/job-alert-jd.py reads the
description of each /Detail/<id> URL emitted here.

Usage: python3 local/pandape-jobs.py MICROSITE_URL [COUNTRY]
COUNTRY is appended to each location, because the cards name only the city.
"""

import datetime
import html
import json
import re
import sys
import urllib.parse
import urllib.request

MICROSITE = re.compile(r"https://([a-z0-9][a-z0-9-]{0,60})\.pandape\.computrabajo\.com/?")
CARD = re.compile(r'<a[^>]*class="card card-vacancy[^"]*"[^>]*href="/Detail/(\d+)"[^>]*>(.*?)</a>', re.S)
FIELD = re.compile(r'icon (icon-[a-z0-9-]+)"></i>\s*</div>\s*([^<]*?)\s*</div>', re.S)
MONTHS = {name: number for number, name in enumerate(
    ("ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"), start=1)}
PAGE_SIZE = 20
MAX_PAGES = 10
USER_AGENT = "Mozilla/5.0 (compatible; career-ops personal job alerts)"


def posted_date(label, today):
    """'29 dic.' has no year: take this year unless that lands in the future."""
    match = re.fullmatch(r"(\d{1,2}) ([a-zñ]{3})\.?", label.strip().lower())
    if not match or match.group(2) not in MONTHS:
        return None
    try:
        date = datetime.date(today.year, MONTHS[match.group(2)], int(match.group(1)))
    except ValueError:
        return None
    if date > today + datetime.timedelta(days=2):
        date = date.replace(year=today.year - 1)
    return date.isoformat()


def parse_cards(markup, base, country, today):
    jobs = []
    for job_id, body in CARD.findall(markup):
        title = re.search(r'<h3[^>]*title="([^"]*)"', body)
        if not title or not html.unescape(title.group(1)).strip():
            continue
        fields = {icon: html.unescape(text).strip() for icon, text in FIELD.findall(body)}
        place = fields.get("icon-location-pin-1")
        modality = fields.get("icon-building-house") or fields.get("icon-user-with-headphones")
        job = {
            "title": html.unescape(title.group(1)).strip(),
            "url": f"{base}/Detail/{job_id}",
            "location": ", ".join(part for part in (place, country, modality) if part),
        }
        label = re.search(r'vacancy-date[^>]*>([^<]*)<', body)
        date = posted_date(label.group(1), today) if label else None
        if date:
            job["date_posted"] = date
        jobs.append(job)
    return jobs


def fetch(url, host, data=None):
    headers = {"User-Agent": USER_AGENT}
    if data is not None:
        headers["X-Requested-With"] = "XMLHttpRequest"
    request = urllib.request.Request(url, data=urllib.parse.urlencode(data).encode() if data is not None else None, headers=headers)
    with urllib.request.urlopen(request, timeout=30) as response:
        if urllib.parse.urlsplit(response.url).hostname != host:
            raise ValueError("redirect_not_allowed")
        return response.read(2_000_000).decode("utf-8", "replace")


def main(args):
    match = MICROSITE.fullmatch(args[0]) if args else None
    if not match or len(args) > 2:
        print("usage: pandape-jobs.py https://<company>.pandape.computrabajo.com [COUNTRY]", file=sys.stderr)
        return 2
    host = f"{match.group(1)}.pandape.computrabajo.com"
    base = f"https://{host}"
    country = args[1].strip() if len(args) == 2 else ""
    today = datetime.date.today()
    jobs = {}
    try:
        for job in parse_cards(fetch(f"{base}/", host), base, country, today):
            jobs[job["url"]] = job
        for page in range(2, MAX_PAGES + 1):
            answer = json.loads(fetch(f"{base}/ListVacancies", host, {"PageNumber": page, "PageSize": PAGE_SIZE}))
            for job in parse_cards(str(answer.get("view") or ""), base, country, today):
                jobs[job["url"]] = job
            if answer.get("isLast") is not False:
                break
    except (OSError, ValueError) as error:
        print(json.dumps({"event": "microsite_error", "error": type(error).__name__, "jobs_read": len(jobs)}), file=sys.stderr)
        if not jobs:
            return 1
    print(json.dumps({"jobs": list(jobs.values())}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
