import json
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import requests
from bs4 import BeautifulSoup


# Remote boards whose posting pages carry a schema.org JobPosting in JSON-LD.
JSON_LD_HOSTS = {
    "remotive.com", "remoteok.com", "weworkremotely.com", "jobicy.com",
    # Chilean board read by local/chiletrabajos-jobs.py.
    "chiletrabajos.cl",
    # Teamtailor career sites of companies tracked in portals.yml.
    "careers.betterfly.com", "global66.teamtailor.com", "careers.geovictoria.com",
    # Hosted job pages of Lever and Ashby, which companies tracked in portals.yml use.
    "jobs.lever.co", "jobs.ashbyhq.com",
}
# Breezy and Pinpoint give each company its own subdomain; their job pages carry JSON-LD too.
JSON_LD_HOST_SUFFIXES = (".breezy.hr", ".pinpointhq.com")
GREENHOUSE_HOSTS = {"job-boards.greenhouse.io", "boards.greenhouse.io"}
GREENHOUSE_JOB = re.compile(r"/([a-z0-9][a-z0-9_-]{0,80})/jobs/(\d{4,20})")
WORKING_NOMADS_FEED = "https://www.workingnomads.com/api/exposed_jobs/"
DATA_ROOT = Path(os.environ.get("CAREER_OPS_ROOT") or Path(__file__).resolve().parents[1])
INDEED_CACHE = DATA_ROOT / "data" / "parser-output" / "indeed" / "descriptions.json"


def html_text(value):
    text = BeautifulSoup(str(value or ""), "html.parser").get_text("\n", strip=True)
    # Some boards entity-escape the HTML inside JSON-LD (&lt;p&gt;), which the first pass turns into literal tags.
    if re.search(r"</?[a-zA-Z][^>]*>", text):
        text = BeautifulSoup(text, "html.parser").get_text("\n", strip=True)
    return text


def bounded(text):
    return text if text and 300 <= len(text) <= 40_000 else None


def job_posting_text(posting):
    """Plain text from a JobPosting object: the facts the evaluator needs, then the description."""
    def names(value):
        items = value if isinstance(value, list) else [value]
        out = []
        for item in items:
            if isinstance(item, dict):
                address = item.get("address") if isinstance(item.get("address"), dict) else {}
                out.append(item.get("name") or ", ".join(str(address.get(k)) for k in ("addressLocality", "addressRegion", "addressCountry") if address.get(k)))
            elif item:
                out.append(str(item))
        return ", ".join(part for part in out if part)
    organization = posting.get("hiringOrganization")
    lines = [
        str(posting.get("title") or ""),
        f"Empresa: {organization.get('name')}" if isinstance(organization, dict) and organization.get("name") else "",
        f"Ubicación: {names(posting.get('jobLocation'))}" if posting.get("jobLocation") else "",
        f"Elegibilidad remota: {names(posting.get('applicantLocationRequirements'))}" if posting.get("applicantLocationRequirements") else "",
        f"Tipo de ubicación: {posting.get('jobLocationType')}" if posting.get("jobLocationType") else "",
        f"Tipo de empleo: {names(posting.get('employmentType'))}" if posting.get("employmentType") else "",
        f"Sueldo publicado: {json.dumps(posting.get('baseSalary'), ensure_ascii=False)}" if posting.get("baseSalary") else "",
        html_text(posting.get("description")),
    ]
    return "\n\n".join(line for line in lines if line)


def extract_json_ld(html):
    soup = BeautifulSoup(html, "html.parser")
    for script in soup.select('script[type="application/ld+json"]'):
        try:
            data = json.loads(script.string or script.get_text() or "", strict=False)
        except ValueError:
            continue
        stack = [data]
        while stack:
            node = stack.pop()
            if isinstance(node, list):
                stack.extend(node)
            elif isinstance(node, dict):
                kind = node.get("@type")
                if kind == "JobPosting" or isinstance(kind, list) and "JobPosting" in kind:
                    text = bounded(job_posting_text(node))
                    if text:
                        return text
                if "@graph" in node:
                    stack.append(node["@graph"])
    return None


RANKMI_JOB = re.compile(r"/tenants/([0-9a-f]{8,32})/job_offer/([A-Za-z0-9]{6,40})")
# Codes seen on live Rankmi postings: 2 renders as "Remoto" and 3 as "Mixto". 0 shows no label.
RANKMI_MODALITY = {2: "Remoto", 3: "Híbrido (mixto)"}


def rankmi_text(body):
    """Plain text from Rankmi's public job_offer JSON: the facts first, then description and requirements."""
    try:
        posting = json.loads(body)
    except ValueError:
        return None
    if not isinstance(posting, dict):
        return None
    availability = posting.get("job_disponibility") if isinstance(posting.get("job_disponibility"), dict) else {}
    place = ", ".join(str(posting[key]) for key in ("commune", "city", "country") if posting.get(key))
    lines = [
        str(posting.get("title") or ""),
        f"Ubicación: {place}" if place else "",
        f"Modalidad: {RANKMI_MODALITY[posting.get('modality')]}" if posting.get("modality") in RANKMI_MODALITY else "",
        f"Tipo de empleo: {availability.get('description')}" if availability.get("description") else "",
        html_text(posting.get("description")),
        html_text(posting.get("requirements")),
    ]
    return bounded("\n\n".join(line for line in lines if line))


def greenhouse_text(body):
    """Plain text from Greenhouse's public job JSON: title, company and location, then the posting."""
    try:
        job = json.loads(body)
    except ValueError:
        return None
    if not isinstance(job, dict):
        return None
    location = job.get("location") if isinstance(job.get("location"), dict) else {}
    lines = [
        str(job.get("title") or ""),
        f"Empresa: {job.get('company_name')}" if job.get("company_name") else "",
        f"Ubicación: {location.get('name')}" if location.get("name") else "",
        html_text(job.get("content")),
    ]
    return bounded("\n\n".join(line for line in lines if line))


def company_board_target(host, path):
    """(address to read, reader) for a posting on a company's own job board, or None."""
    job = GREENHOUSE_JOB.fullmatch(path)
    if host in GREENHOUSE_HOSTS and job:
        # The job page is JavaScript; the same posting is public JSON on the board API.
        return f"https://boards-api.greenhouse.io/v1/boards/{job.group(1)}/jobs/{job.group(2)}", "greenhouse"
    tenant = next((host[: -len(suffix)] for suffix in JSON_LD_HOST_SUFFIXES if host.endswith(suffix)), None)
    if tenant and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", tenant) and path.count("/") >= 2:
        return f"https://{host}{path}", "json-ld"
    return None


TECLA_SALARY = {"montly": "al mes", "monthly": "al mes", "hourly": "por hora"}


def tecla_text(body):
    """Plain text from Tecla's public job JSON: salary and eligible countries first, then the posting."""
    try:
        job = json.loads(body)["data"]["job"]
    except (ValueError, KeyError, TypeError):
        return None
    if not isinstance(job, dict) or job.get("status") != "active":
        return None

    def names(key, field="name"):
        items = job.get(key) if isinstance(job.get(key), list) else []
        values = [(item.get("skill") or {}).get("name") if field == "skill" else item.get("name") for item in items if isinstance(item, dict)]
        return ", ".join(str(value) for value in values if value)

    low, high = job.get("minSalary"), job.get("maxSalary")
    salary = f"${low}" if low and (not high or high == low) else f"${low} - ${high}" if low else ""
    period = TECLA_SALARY.get(job.get("salaryType"), str(job.get("salaryType") or ""))
    commitment = job.get("commitment") if isinstance(job.get("commitment"), dict) else {}
    lines = [
        str(job.get("seniorityName") or job.get("name") or ""),
        "Publicado por Tecla, agencia de reclutamiento. El aviso llama al empleador \"our partner\".",
        f"Sueldo publicado: {salary} {period}".strip() if salary else "",
        f"Jornada: {commitment.get('name')}" if commitment.get("name") else "",
        f"Países elegibles: {names('countries')}" if names("countries") else "",
        f"Países excluidos: {names('excludedCountries')}" if names("excludedCountries") else "",
        f"Habilidades requeridas: {names('requiredSkills', 'skill')}" if names("requiredSkills", "skill") else "",
        f"Habilidades opcionales: {names('optionalSkills', 'skill')}" if names("optionalSkills", "skill") else "",
        html_text(job.get("description")),
        html_text(job.get("companyDescription")),
        html_text(job.get("benefits")),
    ]
    return bounded("\n\n".join(line for line in lines if line))


# Boards whose job page carries the whole posting inside one element.
PAGE_SELECTORS = {"acidlabs": "main", "pandape": ".vacancy-detail"}
REMOTE_POLICY = re.compile(r"remote work policy|política de trabajo remoto", re.IGNORECASE)


def extract_description(html, source):
    if source == "json-ld":
        return extract_json_ld(html)
    if source == "rankmi":
        return rankmi_text(html)
    if source == "tecla":
        return tecla_text(html)
    if source == "greenhouse":
        return greenhouse_text(html)
    soup = BeautifulSoup(html, "html.parser")
    if source == "linkedin":
        description = soup.select_one(".description__text")
        if description is None:
            return None
        nodes = [*soup.select("h1, .topcard__flavor"), description, soup.select_one(".description__job-criteria-list")]
    elif source in PAGE_SELECTORS:
        nodes = [soup.select_one(PAGE_SELECTORS[source])]
    else:
        main = soup.select_one("#right-col")
        if main is None or not main.select_one(".gb-rich-txt"):
            # Since late December 2026 the page has no #right-col: the posting is in JSON-LD,
            # which leaves out the remote policy, so that section still comes from the page.
            posting = extract_json_ld(html)
            if posting is None:
                return None
            policy = [heading.parent.get_text("\n", strip=True) for heading in soup.select("h2,h3") if REMOTE_POLICY.search(heading.get_text())]
            return bounded("\n\n".join([posting, *policy]))
        nodes = [main.select_one(".gb-landing-cover"), *main.select(".gb-rich-txt")]
        for heading in main.select("h2,h3"):
            if REMOTE_POLICY.search(heading.get_text()):
                nodes.append(heading.parent)
    parts = []
    for node in nodes:
        if node is None:
            continue
        for unwanted in node.select("script,style,form,nav,footer"):
            unwanted.decompose()
        parts.append(node.get_text("\n", strip=True))
    text = "\n\n".join(parts)
    if not 300 <= len(text) <= 40_000:
        return None
    return text


def indeed_description(url):
    try:
        cache = json.loads(INDEED_CACHE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise ValueError("description_unavailable") from None
    entry = cache.get(url)
    text = bounded(entry.get("text") if isinstance(entry, dict) else None)
    if not text:
        raise ValueError("description_unavailable")
    return {"text": text, "source_url": url, "retrieved_at_url": "indeed-scan-cache"}


def working_nomads_description(url, session):
    response = session.get(WORKING_NOMADS_FEED, timeout=(10, 20), allow_redirects=False)
    response.raise_for_status()
    for job in response.json():
        if isinstance(job, dict) and job.get("url") == url:
            lines = [str(job.get("title") or ""), f"Empresa: {job.get('company_name')}" if job.get("company_name") else "",
                     f"Ubicación: {job.get('location')}" if job.get("location") else "", html_text(job.get("description"))]
            text = bounded("\n\n".join(line for line in lines if line))
            if text:
                return {"text": text, "source_url": url, "retrieved_at_url": WORKING_NOMADS_FEED}
    raise ValueError("description_unavailable")


RATE_LIMITED_EXIT = 3
# LinkedIn refuses python-requests far more often than curl from the same address
# (see lib/linkedin/search.py), so its postings are read through the system curl,
# under curl's own name.
CURL = os.environ.get("CAREER_OPS_CURL", "/usr/bin/curl")


def rate_limited(error):
    return isinstance(error, requests.HTTPError) and getattr(error.response, "status_code", None) == 429


def curl_get(url):
    """One GET through curl, without redirects, proxies or a curl config file.

    Returns (redirect URL or "", body); raises requests.HTTPError for a 4xx or 5xx.
    """
    command = [
        CURL, "-q", "--silent", "--globoff", "--proto", "=https", "--noproxy", "*",
        "--connect-timeout", "10", "--max-time", "25", "--max-filesize", "1000000",
        "--output", "-", "--write-out", "%{stderr}%{http_code}\n%{redirect_url}", url,
    ]
    try:
        done = subprocess.run(command, capture_output=True, timeout=40, check=False)
    except (OSError, subprocess.SubprocessError) as error:
        raise requests.ConnectionError(type(error).__name__) from None
    status, _, redirect = done.stderr.decode("utf-8", "replace").partition("\n")
    if done.returncode != 0 or not status.isdigit() or int(status) < 100:
        raise requests.ConnectionError("curl")
    if int(status) >= 400:
        response = requests.Response()
        response.status_code = int(status)
        raise requests.HTTPError(response=response)
    if len(done.stdout) > 1_000_000:
        raise ValueError("response_too_large")
    return (redirect.strip() if 300 <= int(status) < 400 else ""), done.stdout


def allowed_redirect(redirect, parsed, host):
    destination = urlsplit(redirect)
    if destination.netloc == "":
        redirect = f"https://{parsed.netloc}{redirect}"
        destination = urlsplit(redirect)
    if destination.scheme != "https" or (destination.hostname or "").lower() != host:
        raise ValueError("redirect_not_allowed")
    return redirect


def fetch_description(url):
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.username or parsed.password or parsed.port:
        raise ValueError("unsupported_url")
    host = (parsed.hostname or "").lower()
    if host == "cl.indeed.com" and parsed.path == "/viewjob" and re.fullmatch(r"[0-9a-f]{16}", (parse_qs(parsed.query).get("jk") or [""])[0]):
        return indeed_description(url)
    if host == "www.workingnomads.com" and parsed.path.startswith("/job/go/"):
        with requests.Session() as session:
            session.trust_env = False
            return working_nomads_description(url, session)
    if parsed.hostname == "www.linkedin.com" and re.fullmatch(r"/jobs/view/\d+", parsed.path):
        target = f"https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/{parsed.path.rsplit('/', 1)[1]}"
        source = "linkedin"
    elif parsed.hostname == "www.getonbrd.com" and parsed.path.startswith("/jobs/"):
        target = url
        source = "getonbrd"
    elif host == "acidlabs.com" and re.fullmatch(r"/en/jobs/[a-z0-9-]+-\d+", parsed.path):
        target = url
        source = "acidlabs"
    elif host.endswith(".pandape.computrabajo.com") and re.fullmatch(r"/Detail/\d+", parsed.path):
        target = url
        source = "pandape"
    elif host == "ats.rankmi.com" and RANKMI_JOB.fullmatch(parsed.path):
        tenant, token = RANKMI_JOB.fullmatch(parsed.path).groups()
        target = f"https://ats.rankmi.com/api/v1/selection_processes/tenants/{tenant}/job_offer/{token}"
        source = "rankmi"
    elif host == "app.tecla.io" and parsed.path == "/job" and re.fullmatch(r"id=\d{1,9}", parsed.query):
        # The job page is JavaScript; the same posting is public JSON on the API host.
        target = f"https://api.tecla.io/api/jobs/{parsed.query[3:]}/jobStandalone/"
        source = "tecla"
    elif host.removeprefix("www.") in JSON_LD_HOSTS and parsed.path.count("/") >= 2:
        target = url
        source = "json-ld"
    elif not parsed.query and company_board_target(host, parsed.path):
        target, source = company_board_target(host, parsed.path)
    else:
        raise ValueError("unsupported_source")
    if source == "linkedin" and os.path.isfile(CURL):
        for _ in range(3):
            redirect, body = curl_get(target)
            if redirect:
                target = allowed_redirect(redirect, parsed, host)
                continue
            text = extract_description(body, source)
            if not text:
                raise ValueError("description_unavailable")
            return {"text": text, "source_url": url, "retrieved_at_url": target}
        raise ValueError("redirect_limit")
    session = requests.Session()
    session.trust_env = False
    session.headers["User-Agent"] = "Mozilla/5.0 (compatible; career-ops personal job alerts)"
    with session:
        for _ in range(3):
            with session.get(target, timeout=(10, 15), allow_redirects=False, stream=True) as response:
                if response.is_redirect:
                    target = allowed_redirect(response.headers.get("Location", ""), parsed, host)
                    continue
                response.raise_for_status()
                chunks = []
                size = 0
                for chunk in response.iter_content(65536):
                    size += len(chunk)
                    if size > 1_000_000:
                        raise ValueError("response_too_large")
                    chunks.append(chunk)
                text = extract_description(b"".join(chunks), source)
                if not text:
                    raise ValueError("description_unavailable")
                return {"text": text, "source_url": url, "retrieved_at_url": target}
    raise ValueError("redirect_limit")


if __name__ == "__main__":
    try:
        result = fetch_description(json.load(sys.stdin)["url"])
        print(json.dumps(result, ensure_ascii=False))
    except (ValueError, KeyError, requests.RequestException) as error:
        print(json.dumps({"error": type(error).__name__}), file=sys.stderr)
        # Exit 3 tells the caller the board is rate-limiting, so it stops asking for this pass.
        sys.exit(RATE_LIMITED_EXIT if rate_limited(error) else 1)
