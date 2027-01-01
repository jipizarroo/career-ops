import json
import math
import os
import random
import subprocess
import sys
import time
from contextlib import redirect_stdout
from datetime import datetime, timezone
from urllib.parse import urlencode, urlsplit

import requests
from jobspy import scrape_jobs

MAX_QUERIES = 20
MAX_TERM_LENGTH = 160
MAX_REQUESTS = 100
# Exit code when LinkedIn stops the run after it already answered something: the
# rows already printed stay usable, and the events say which queries finished
# (query_done) and how far a cut one got (query_partial).
PARTIAL_EXIT = 3
# LinkedIn's guest search answers ten postings per request.
PAGE_SIZE = 10
ALLOWED_HOST = "www.linkedin.com"
# A request LinkedIn answers with HTTP 429 is retried after these waits (seconds,
# one entry per retry of the whole run, not of each request). The run waits at
# most RETRY_BUDGET_SECONDS, so the Node caller's timeout never cuts a run that
# still holds complete queries.
# One retry per run: LinkedIn refuses about two requests in three whatever came
# before, retries included, and half of the refusals logged up to 2027-01-01 were
# retries. Waiting under a minute passed 12 times in 50, 80 to 125 seconds 11 in
# 28. Past the retry the caller comes back on its next pass and resumes the cut
# query from the page it reached.
DEFAULT_RETRY_WAITS = (90.0,)
# Every request waits this long after the previous one (seconds, "low-high"):
# LinkedIn starts refusing an address that asks in bursts.
DEFAULT_REQUEST_PAUSE = "25-40"
RETRY_BUDGET_SECONDS = 900
original_request = requests.Session.request
# LinkedIn refuses python-requests far more often than curl from the same address
# and in the same minute (2026-12-31: eight refusals in a row against curl's six
# answers out of nine), whatever User-Agent requests sends. So each request goes
# out through the system curl, under curl's own name. JOBSPY_TRANSPORT=requests
# keeps the requests transport.
CURL = os.environ.get("JOBSPY_CURL", "/usr/bin/curl")
# Response headers kept in the run log next to each status. They tell a refusal by
# quota (Retry-After) from a bot challenge (cf-mitigated) and name the data center
# that answered, which is what deciding how often to ask depends on.
DIAGNOSTIC_HEADERS = ("Retry-After", "cf-mitigated", "x-li-fabric", "x-li-pop")
request_count = 0
last_request_at = None
pages_answered = 0
retries_used = 0
retry_wait_spent = 0.0
failure_reason = None


def log(event, **fields):
    at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    print(json.dumps({"event": event, "at": at, **fields}), file=sys.stderr, flush=True)


def response_diagnostics(response):
    """Size and the diagnostic headers of a response, for the run log."""
    found = {name.lower().replace("-", "_"): str(response.headers.get(name))[:80] for name in DIAGNOSTIC_HEADERS if response.headers.get(name)}
    return {"bytes": len(getattr(response, "text", None) or ""), **found}


def clean_scalar(value):
    if value is None or isinstance(value, float) and math.isnan(value):
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def retry_waits():
    raw = os.environ.get("JOBSPY_RATE_LIMIT_RETRY_SECONDS")
    if raw is None:
        return DEFAULT_RETRY_WAITS
    try:
        return tuple(float(part) for part in raw.split(",") if part.strip())
    except ValueError:
        return DEFAULT_RETRY_WAITS


def retry_wait(response, base):
    """Seconds to wait before retrying a 429, or None once the run's waiting budget is spent."""
    wait = base * random.uniform(0.8, 1.2)
    try:
        wait = max(wait, float(response.headers.get("Retry-After") or 0))
    except (TypeError, ValueError):
        pass
    return wait if retry_wait_spent + wait <= RETRY_BUDGET_SECONDS else None


class CurlResponse:
    history = ()

    def __init__(self, url, status, headers, text):
        self.url = url
        self.status_code = status
        self.headers = headers
        self.text = text

    def close(self):
        pass


def curl_request(session, method, url, *args, **kwargs):
    """One GET through curl, without redirects, proxies or a curl config file."""
    params = kwargs.get("params")
    target = url + (("&" if "?" in url else "?") + urlencode(params) if params else "")
    command = [
        CURL, "-q", "--silent", "--globoff", "--proto", "=https", "--noproxy", "*",
        "--connect-timeout", "10", "--max-time", "40", "--header", "Accept-Language: en-US,en;q=0.9",
        "--output", "-", "--write-out", "%{stderr}%{http_code}" + "".join(f"\n%header{{{name.lower()}}}" for name in DIAGNOSTIC_HEADERS), target,
    ]
    try:
        done = subprocess.run(command, capture_output=True, timeout=60, check=False)
    except (OSError, subprocess.SubprocessError) as error:
        raise requests.RequestException(type(error).__name__) from None
    status, *values = done.stderr.decode("utf-8", "replace").split("\n")
    if done.returncode != 0 or not status.isdigit() or int(status) < 100:
        raise requests.RequestException("curl")
    headers = {name: value.strip() for name, value in zip(DIAGNOSTIC_HEADERS, values) if value.strip()}
    return CurlResponse(target, int(status), headers, done.stdout.decode("utf-8", "replace"))


def request_pause():
    try:
        low, high = (float(part) for part in os.environ.get("JOBSPY_QUERY_PAUSE_SECONDS", DEFAULT_REQUEST_PAUSE).split("-"))
    except ValueError:
        low, high = (float(part) for part in DEFAULT_REQUEST_PAUSE.split("-"))
    return random.uniform(low, high)


def send_request(session, method, url, *args, **kwargs):
    global last_request_at
    if last_request_at is not None:
        wait = last_request_at + request_pause() - time.monotonic()
        if wait > 0:
            time.sleep(wait)
    last_request_at = time.monotonic()
    if os.environ.get("JOBSPY_TRANSPORT") == "requests" or not os.path.isfile(CURL):
        return original_request(session, method, url, *args, **kwargs)
    return curl_request(session, method, url, *args, **kwargs)


def guarded_request(session, method, url, *args, **kwargs):
    global request_count, pages_answered, retries_used, retry_wait_spent, failure_reason
    session.trust_env = False
    waits = retry_waits()
    while True:
        request_count += 1
        host = urlsplit(url).hostname
        if method.upper() != "GET" or host != ALLOWED_HOST:
            failure_reason = "request_policy_violation"
            log("request_blocked", reason=failure_reason, method=method.upper(), host=host or "")
            raise RuntimeError(failure_reason)
        if request_count > MAX_REQUESTS:
            failure_reason = "request_budget_exceeded"
            log("request_blocked", reason=failure_reason)
            raise RuntimeError(failure_reason)
        try:
            response = send_request(session, method, url, *args, **kwargs)
        except requests.RequestException as error:
            failure_reason = "network_error"
            log("http_error", error_type=type(error).__name__)
            raise RuntimeError(failure_reason) from None
        if any(urlsplit(item.url).hostname != ALLOWED_HOST for item in response.history) or urlsplit(response.url).hostname != ALLOWED_HOST:
            failure_reason = "redirect_outside_allowlist"
            log("request_blocked", reason=failure_reason)
            raise RuntimeError(failure_reason)
        log("http_response", status=response.status_code, **response_diagnostics(response))
        if response.status_code == 429 and retries_used < len(waits):
            wait = retry_wait(response, waits[retries_used])
            if wait is not None:
                retries_used += 1
                retry_wait_spent += wait
                # Not an http_error event: the Node caller reads that one as the run's failure.
                log("rate_limit_retry", retry=retries_used, wait_seconds=round(wait, 1))
                response.close()
                time.sleep(wait)
                continue
        if response.status_code >= 400:
            failure_reason = "rate_limited" if response.status_code == 429 else "http_error"
            log("http_error", status=response.status_code, reason=failure_reason)
            raise RuntimeError(failure_reason)
        pages_answered += 1
        return response


def read_queries():
    try:
        queries = json.load(sys.stdin)
    except json.JSONDecodeError:
        raise ValueError("stdin debe contener JSON con las consultas") from None
    if not isinstance(queries, list) or not 1 <= len(queries) <= MAX_QUERIES:
        raise ValueError(f"se requieren entre 1 y {MAX_QUERIES} consultas")
    checked = []
    for query in queries:
        if not isinstance(query, dict):
            raise TypeError("cada consulta debe ser un objeto")
        term = query.get("term")
        location = query.get("location")
        if not isinstance(term, str) or not term.strip() or len(term) > MAX_TERM_LENGTH:
            raise ValueError("term inválido")
        if not isinstance(location, str) or not location.strip() or len(location) > MAX_TERM_LENGTH:
            raise ValueError("location inválida")
        # Optional per-query window; without it the query uses JOBSPY_HOURS_OLD.
        hours = query.get("hours")
        if hours is not None and (isinstance(hours, bool) or not isinstance(hours, int) or not 1 <= hours <= 720):
            raise ValueError("hours inválido")
        # Optional page offset: a query LinkedIn cut earlier resumes after the postings it already gave.
        offset = query.get("offset") or 0
        if isinstance(offset, bool) or not isinstance(offset, int) or not 0 <= offset <= 990 or offset % PAGE_SIZE:
            raise ValueError("offset inválido")
        # Optional per-query limit of postings; without it the query uses JOBSPY_RESULTS_PER_QUERY.
        results = query.get("results")
        if results is not None and (isinstance(results, bool) or not isinstance(results, int) or not 1 <= results <= 50):
            raise ValueError("results inválido")
        checked.append({"term": term.strip(), "location": location.strip(), "hours": hours, "offset": offset, "results": results})
    return checked


def main():
    try:
        queries = read_queries()
        hours_old = int(os.environ["JOBSPY_HOURS_OLD"])
        results_wanted = int(os.environ["JOBSPY_RESULTS_PER_QUERY"])
        if not 1 <= hours_old <= 720 or not 1 <= results_wanted <= 50:
            raise ValueError("hours o limit fuera de rango")
    except (KeyError, TypeError, ValueError) as error:
        log("input_error", error_type=type(error).__name__)
        return 2

    # Queries run in the order given: the caller puts first the one that has gone
    # longest without completing, so a rate limit never starves the same query twice.
    completed = 0
    salvaged = 0

    def emit(jobs):
        """Prints the postings of a result, or returns the reason it cannot be used."""
        columns = set(jobs.columns)
        if any(field not in columns for field in ("id", "title", "company", "location", "job_url")):
            return "missing_result_field"
        posted_field = "date_posted" if "date_posted" in columns else None
        for row in jobs.to_dict(orient="records"):
            record = {
                "id": clean_scalar(row.get("id")),
                "title": clean_scalar(row.get("title")),
                "company": clean_scalar(row.get("company")),
                "location": clean_scalar(row.get("location")),
                "job_url": clean_scalar(row.get("job_url")),
                "date_posted": clean_scalar(row.get(posted_field)) if posted_field else None,
            }
            print(json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":")), flush=True)
        return None

    def stop(index, reason):
        log("query_error", index=index, reason=reason)
        if completed or salvaged:
            log("partial_stop", completed=completed, queries=len(queries), reason=reason)
            return PARTIAL_EXIT
        return 2

    requests.Session.request = guarded_request
    try:
        for index, query in enumerate(queries, start=1):
            query_hours = query["hours"] or hours_old
            log("query_start", index=index, hours=query_hours, term=query["term"], location=query["location"])
            request_count_before = request_count
            pages_before = pages_answered
            offset = query["offset"]
            scrape_arguments = {"offset": offset} if offset else {}
            try:
                with redirect_stdout(sys.stderr):
                    jobs = scrape_jobs(
                        site_name=["linkedin"],
                        search_term=query["term"],
                        location=query["location"],
                        results_wanted=max(1, (query["results"] or results_wanted) - offset),
                        hours_old=query_hours,
                        fetch_description=False,
                        verbose=0,
                        **scrape_arguments,
                    )
            except Exception as error:  # noqa: BLE001
                log("query_exception", index=index, error_type=type(error).__name__)
                return stop(index, failure_reason or "jobspy_error")
            if failure_reason in ("rate_limited", "network_error"):
                # LinkedIn cut the query after answering some pages: their postings are
                # real, so they go out, and the caller resumes after them next time.
                pages = pages_answered - pages_before
                if pages and len(jobs) and emit(jobs) is None:
                    salvaged += len(jobs)
                    log("query_partial", index=index, rows=len(jobs), next_offset=offset + pages * PAGE_SIZE)
                return stop(index, failure_reason)
            if getattr(jobs, "attrs", {}).get("errors"):
                return stop(index, failure_reason or "jobspy_error")
            if failure_reason:
                return stop(index, failure_reason)
            if request_count == request_count_before:
                log("query_error", index=index, reason="no_http_request")
                return 2
            problem = emit(jobs)
            if problem:
                log("query_error", index=index, reason=problem)
                return 2
            log("query_done", index=index, rows=len(jobs))
            completed += 1
    finally:
        requests.Session.request = original_request
    log("search_finish", queries=len(queries), requests=request_count)
    return 0


if __name__ == "__main__":
    sys.exit(main())
