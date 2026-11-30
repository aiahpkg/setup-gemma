"""Download and verify pinned GGUF ranges."""
import argparse
import concurrent.futures
from concurrent.futures import FIRST_COMPLETED
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
import hashlib
import http.client
import os
from pathlib import Path
import random
import re
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request

MIB = 1024 * 1024
COPY_BUFFER_SIZE = 1024 * 1024
RANGE_SIZE = 32 * MIB
WORKERS = 16
SEED_LIMIT = 8
SEED_BYTES = SEED_LIMIT * RANGE_SIZE
SHARED_MEMORY = Path("/dev/shm")
SHA256 = re.compile(r"[0-9a-f]{64}")
MAX_ATTEMPTS = 3
TLS_CONTEXT = ssl.create_default_context()
TLS_CONTEXT.set_alpn_protocols(["http/1.1"])
REQUEST_TIMEOUT = 20
RETRYABLE_HTTP = {408, 425, 429}


class TransientRangeError(Exception):
    def __init__(self, message, retry_after=None):
        super().__init__(message)
        self.retry_after = retry_after


class PermanentRangeError(ValueError):
    pass


class DownloadCancelled(Exception):
    pass


@dataclass(frozen=True)
class Model:
    repo: str
    revision: str
    filename: str
    digest: str
    size: int

    @property
    def url(self):
        return f"https://huggingface.co/{self.repo}/resolve/{self.revision}/{self.filename}"


@dataclass(frozen=True)
class Pin:
    model: Model
    workers: int
    bounds: list
    digests: list


def read_pin(path):
    repo, revision, filename, checksum, length, *lines = path.read_text().splitlines()
    model = Model(repo, revision, filename, checksum, int(length))
    # Legacy pins describe three evenly divided ranges.
    workers = 3
    bounds = [(model.size * i // 3, model.size * (i + 1) // 3) for i in range(3)]
    if lines and (layout := re.fullmatch(r"ranges ([1-9][0-9]*) ([1-9][0-9]*)", lines[0])):
        span, workers = map(int, layout.groups())
        lines.pop(0)
        if (model.size + span - 1) // span > len(lines):
            raise ValueError("invalid GGUF range count")
        bounds = [(start, min(start + span, model.size)) for start in range(0, model.size, span)]
    # Older range manifests also describe slices once shipped in preload images.
    seeds = frozenset()
    if lines and lines[0].startswith("seed "):
        seeds = frozenset(lines.pop(0).split()[1:])
    if (model.size < 3 or not 1 <= workers <= 32 or len(lines) != len(bounds)
            or not all(SHA256.fullmatch(digest) for digest in [checksum, *lines])
            or not seeds.issubset(lines) or len(seeds) > SEED_LIMIT):
        raise ValueError("invalid GGUF range manifest")
    lengths = {}
    for digest, (start, stop) in zip(lines, bounds):
        if lengths.setdefault(digest, stop - start) != stop - start:
            raise ValueError("a range hash must have a consistent size")
    if sum(lengths[digest] for digest in seeds) > SEED_BYTES:
        raise ValueError("baked GGUF ranges exceed the byte budget")
    return Pin(model, workers, bounds, lines)


def copy_range(stream, out, offset, length, expected, cancel=None, network=False, last=True, fd=None):
    digest = hashlib.sha256()
    remaining = length
    use_pwrite = fd is not None and hasattr(os, "pwrite") and hasattr(stream, "readinto")
    if use_pwrite:
        buf = bytearray(min(length, COPY_BUFFER_SIZE))
        view = memoryview(buf)
        pos = offset
        while remaining:
            if cancel is not None and cancel.is_set():
                raise DownloadCancelled("range download cancelled")
            want = min(remaining, len(buf))
            try:
                count = stream.readinto(view[:want])
            except (OSError, http.client.HTTPException, socket.timeout) as error:
                if network:
                    raise TransientRangeError("network read failed") from error
                raise
            if not count:
                if network:
                    raise TransientRangeError("incomplete GGUF range")
                raise EOFError("incomplete GGUF range")
            chunk_view = view[:count]
            written = 0
            while written < count:
                wrote = os.pwrite(fd, chunk_view[written:], pos + written)
                if wrote <= 0:
                    raise OSError("incomplete local GGUF write")
                written += wrote
            digest.update(chunk_view)
            pos += count
            remaining -= count
    else:
        out.seek(offset)
        while remaining:
            if cancel is not None and cancel.is_set():
                raise DownloadCancelled("range download cancelled")
            try:
                chunk = stream.read(min(remaining, COPY_BUFFER_SIZE))
            except (OSError, http.client.HTTPException, socket.timeout) as error:
                if network:
                    raise TransientRangeError("network read failed") from error
                raise
            if not chunk:
                if network:
                    raise TransientRangeError("incomplete GGUF range")
                raise EOFError("incomplete GGUF range")
            if out.write(chunk) != len(chunk):
                raise OSError("incomplete local GGUF write")
            digest.update(chunk)
            remaining -= len(chunk)
    if cancel is not None and cancel.is_set():
        raise DownloadCancelled("range download cancelled")
    if expected is not None and digest.hexdigest() != expected:
        raise PermanentRangeError("GGUF range failed verification")
    if not last:
        return
    try:
        extra = stream.read(1)
    except (OSError, http.client.HTTPException, socket.timeout) as error:
        if network:
            raise TransientRangeError("network read failed") from error
        raise
    if extra:
        raise PermanentRangeError("GGUF range returned too many bytes")


def retry_after_seconds(value):
    if not value:
        return None
    try:
        return min(30.0, max(0.0, float(value)))
    except ValueError:
        try:
            delay = (parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            return None
        return min(30.0, max(0.0, delay))


def resolve_download_url(url):
    try:
        request = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT, context=TLS_CONTEXT) as response:
            final_url = response.geturl()
            if final_url and final_url.startswith("https://"):
                return final_url
    except Exception:
        pass
    return url


def fetch_range(model, bounds, target, offset, expected, cancel=None, parts=None, direct_url=None, fd=None):
    start, stop = bounds
    end = stop - 1
    base_url = direct_url or model.url
    for attempt in range(MAX_ATTEMPTS):
        if cancel is not None and cancel.is_set():
            raise DownloadCancelled("range download cancelled")
        suffix = f"&retry={attempt}" if attempt else ""
        sep = "&" if "?" in base_url else "?"
        request_url = f"{base_url}{sep}range={start}-{end}{suffix}" if base_url == model.url else base_url
        request = urllib.request.Request(request_url,
                                         headers={"Range": f"bytes={start}-{end}"})
        try:
            try:
                response = urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT, context=TLS_CONTEXT)
            except urllib.error.HTTPError as error:
                if error.code in RETRYABLE_HTTP or 500 <= error.code < 600:
                    failure = TransientRangeError(
                        f"transient HTTP {error.code}",
                        retry_after_seconds(
                            None if error.headers is None else error.headers.get("Retry-After"),
                        ),
                    )
                else:
                    failure = PermanentRangeError(f"permanent HTTP {error.code}")
                error.close()
                raise failure from error
            except (urllib.error.URLError, OSError, http.client.HTTPException) as error:
                raise TransientRangeError("network request failed") from error
            with response:
                if response.status != 206 or response.headers.get("Content-Range") != f"bytes {start}-{end}/{model.size}":
                    raise PermanentRangeError("unexpected GGUF Content-Range")
                segments = parts or [(offset, stop - start, expected)]
                if fd is not None:
                    for index, (destination, length, digest) in enumerate(segments):
                        copy_range(response, None, destination, length, digest, cancel=cancel,
                                   network=True, last=index == len(segments) - 1, fd=fd)
                else:
                    with target.open("r+b") as out:
                        for index, (destination, length, digest) in enumerate(segments):
                            copy_range(response, out, destination, length, digest, cancel=cancel,
                                       network=True, last=index == len(segments) - 1)
            return attempt
        except TransientRangeError as error:
            print(f"Gemma range {start}-{end}: attempt={attempt+1} error={type(error).__name__}", flush=True)
            if attempt + 1 == MAX_ATTEMPTS:
                raise
            delay = error.retry_after
            if delay is None:
                delay = random.uniform(0.8, 1.2) * min(8, 2 ** attempt)
            if cancel is None:
                time.sleep(delay)
            elif cancel.wait(delay):
                raise DownloadCancelled("range download cancelled") from error


def allocate(target, size):
    with target.open("wb") as out:
        # On runner shared memory, let range writes allocate pages as bytes arrive.
        if hasattr(os, "posix_fallocate") and SHARED_MEMORY not in target.resolve().parents:
            os.posix_fallocate(out.fileno(), 0, size)
        else:
            out.truncate(size)


def run_bounded_jobs(pool, items, worker, cancel, workers):
    iterator = iter(enumerate(items))
    active = {}
    results = [None] * len(items)
    exhausted = False

    def submit_until_full():
        nonlocal exhausted
        while not exhausted and len(active) < workers:
            try:
                index, item = next(iterator)
            except StopIteration:
                exhausted = True
                return
            active[pool.submit(worker, item)] = index

    try:
        submit_until_full()
        while active:
            done, _ = concurrent.futures.wait(
                active, return_when=FIRST_COMPLETED,
            )
            for job in done:
                index = active.pop(job)
                results[index] = job.result()
            submit_until_full()
    except BaseException:
        cancel.set()
        jobs = tuple(active)
        for job in jobs:
            job.cancel()
        concurrent.futures.wait(jobs)
        raise
    return results


def download(pin, target, group_ranges=1):
    pin = read_pin(pin)
    override = os.environ.get("AIAH_DOWNLOAD_WORKERS") or "pin"
    workers = pin.workers if override == "pin" else int(override)
    if not 1 <= workers <= 32:
        raise ValueError("download worker count must be between 1 and 32")
    started = time.monotonic()
    allocate(target, pin.model.size)
    direct_url = resolve_download_url(pin.model.url)

    fd = os.open(target, os.O_RDWR) if hasattr(os, "pwrite") else None
    try:
        def prepare_group(first, cancel):
            parts = [(start, stop - start, pin.digests[i])
                     for i, (start, stop) in enumerate(pin.bounds[first:first + group_ranges], first)]
            start = parts[0][0]
            stop = parts[-1][0] + parts[-1][1]
            return fetch_range(pin.model, (start, stop), target, start, None, cancel, parts, direct_url, fd=fd)

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            if not 1 <= group_ranges <= 8:
                raise ValueError("group size must be between 1 and 8")
            cancel = threading.Event()
            results = run_bounded_jobs(pool, range(0, len(pin.bounds), group_ranges),
                                       lambda i: prepare_group(i, cancel), cancel, workers)
    finally:
        if fd is not None:
            os.close(fd)
    print(f"Gemma download: bytes={pin.model.size} ranges={len(pin.bounds)} workers={workers} "
          f"http_ranges={len(results)} "
          f"retries={sum(results)} "
          f"transfer_verify_ms={(time.monotonic()-started)*1000:.0f}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", type=Path)
    parser.add_argument("--pin", type=Path, default=Path(__file__).with_name("gemma.pin"))
    parser.add_argument("--group-ranges", type=int, default=1)
    args = parser.parse_args()
    download(args.pin, args.target, args.group_ranges)


if __name__ == "__main__":
    main()
