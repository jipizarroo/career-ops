"""Rankmi ATS parser for career-ops' local-parser provider (jobs-json-v1 on stdout).

Rankmi career portals are a JavaScript page backed by a public listing endpoint.
Each argument is the portal URL of one company:

    https://ats.rankmi.com/tenants/<tenant>/organizations/<slug>

Only that host is contacted, with no credentials. lib/job-alert-jd.py reads the
description of each job_offer URL emitted here.

Usage: python3 local/rankmi-jobs.py PORTAL_URL [PORTAL_URL...]
"""

import json
import re
import sys
import urllib.request
from urllib.parse import urlsplit

HOST = "ats.rankmi.com"
PORTAL = re.compile(r"https://ats\.rankmi\.com/tenants/([0-9a-f]{8,32})/organizations/([a-z0-9][a-z0-9_-]{0,80})/?")
TOKEN = re.compile(r"[A-Za-z0-9]{6,40}")
PAGE_SIZE = 50
MAX_PAGES = 5
# Codes seen on live postings: 2 renders as "Remoto" and 3 as "Mixto". 0 shows no label.
MODALITY = {2: "Remoto", 3: "Híbrido"}


def parse_portal(url):
    match = PORTAL.fullmatch(url)
    if not match:
        raise ValueError(f"URL de portal Rankmi no válida: {url}")
    return match.group(1), match.group(2)


def to_job(posting, tenant, fallback_company):
    title = str(posting.get("title") or "").strip()
    token = str(posting.get("token") or "")
    if not title or not TOKEN.fullmatch(token):
        return None
    organization = posting.get("organization") if isinstance(posting.get("organization"), dict) else {}
    place = str(posting.get("long_location") or posting.get("short_location") or posting.get("country") or "").strip()
    modality = MODALITY.get(posting.get("modality"))
    job = {
        "title": title,
        "url": f"https://{HOST}/tenants/{tenant}/job_offer/{token}",
        "company": str(organization.get("name") or fallback_company).strip(),
        "location": ", ".join(part for part in (place, modality) if part),
    }
    posted = str(posting.get("postulation_date") or posting.get("created_at") or "")[:10]
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", posted):
        job["date_posted"] = posted
    return job


def fetch_page(tenant, slug, page):
    request = urllib.request.Request(
        f"https://{HOST}/api/v1/tenants/{tenant}/organizations/{slug}/selection_processes?page={page}&items={PAGE_SIZE}",
        data=json.dumps({"order": "newest"}).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json",
                 "User-Agent": "Mozilla/5.0 (compatible; career-ops personal job alerts)"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        if urlsplit(response.url).hostname != HOST:
            raise ValueError("redirect_not_allowed")
        postings = json.loads(response.read(2_000_000))
    if not isinstance(postings, list):
        raise ValueError("unexpected_response")
    return postings


def main(portals):
    if not portals:
        print("usage: rankmi-jobs.py PORTAL_URL [PORTAL_URL...]", file=sys.stderr)
        return 2
    jobs = {}
    failed = 0
    for portal in portals:
        try:
            tenant, slug = parse_portal(portal)
            for page in range(1, MAX_PAGES + 1):
                postings = fetch_page(tenant, slug, page)
                for posting in postings:
                    job = to_job(posting, tenant, slug) if isinstance(posting, dict) else None
                    if job:
                        jobs[job["url"]] = job
                if len(postings) < PAGE_SIZE:
                    break
        except (OSError, ValueError) as error:
            failed += 1
            print(json.dumps({"event": "portal_error", "portal": portal, "error": type(error).__name__}), file=sys.stderr)
    if failed == len(portals):
        return 1
    print(json.dumps({"jobs": list(jobs.values())}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
