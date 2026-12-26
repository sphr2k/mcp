"""Read still frames from one video. Takes a JSON request on stdin and prints a JSON result.

server.py runs this as a process of its own, so that a time limit can end it.
"""
import base64
import bisect
import http.client
import io
import json
import queue
import re
import sys
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from urllib.parse import urljoin, urlparse

import av

MAX_WIDTH = 1280
MAX_FETCH = 8 << 20
MAX_JPEG = 1 << 20
FETCH_TIMEOUT_S = 40
# YouTube lets an address other than the resolving one wait about 20 seconds for each segment
# and then refuses a quarter of the requests at random. A request without an answer gets two more beside it.
SLOW_AFTER_S = 3
# Metadata often rounds the duration up.
END_TOLERANCE_S = 1


class FrameError(Exception):
    """A message for the caller. It never contains a URL."""


def fetch(url, headers, byte_range=None):
    """Download from the first request that the source accepts."""
    if urlparse(url).scheme not in ("http", "https"):
        raise FrameError("The video playlist contains an unsupported address.")
    headers = dict(headers)
    if byte_range:
        headers["Range"] = f"bytes={byte_range[0]}-{byte_range[0] + byte_range[1] - 1}"
    answers, accepted = queue.Queue(), threading.Event()

    def ask():
        try:
            answer = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=FETCH_TIMEOUT_S)
        except Exception as err:
            answer = err
        if accepted.is_set() and not isinstance(answer, Exception):
            answer.close()
        answers.put(answer)

    def start(count):
        for _ in range(count):
            threading.Thread(target=ask, daemon=True).start()
        return count

    pending = start(1)
    try:
        answer = answers.get(timeout=SLOW_AFTER_S)
    except queue.Empty:
        pending += start(2)
        answer = answers.get()
    while isinstance(answer, Exception) and pending > 1:
        pending -= 1
        answer = answers.get()
    accepted.set()
    if isinstance(answer, urllib.error.HTTPError):
        raise FrameError(f"The source refused the video data (HTTP {answer.code}). Try again later.")
    try:
        if isinstance(answer, Exception):
            raise answer
        with answer:
            data = answer.read(MAX_FETCH + 1)
    except (OSError, ValueError, http.client.HTTPException):
        raise FrameError("The source did not deliver the video data. Try again later.") from None
    if len(data) > MAX_FETCH:
        raise FrameError("The video segments are too large. Use a lower max_height.")
    return data


def parse_playlist(text, base):
    """Return the segments as (start, url, byte range, init section) and the duration."""

    def byte_range(value, after):
        length, _, offset = value.partition("@")
        return (int(offset) if offset else after, int(length))

    segments, clock, length, part, init, end = [], 0.0, 0.0, None, None, 0
    for line in map(str.strip, text.splitlines()):
        if line.startswith("#EXT-X-KEY:") and "METHOD=NONE" not in line:
            raise FrameError("The video is encrypted and cannot be read.")
        if line.startswith("#EXT-X-MAP:"):
            size = re.search(r'BYTERANGE="([^"]+)"', line)
            uri = re.search(r'URI="([^"]+)"', line)
            init = (urljoin(base, uri[1]), byte_range(size[1], 0) if size else None)
        elif line.startswith("#EXTINF:"):
            length = float(line[8:].split(",")[0])
        elif line.startswith("#EXT-X-BYTERANGE:"):
            part = byte_range(line[17:], end)
            end = sum(part)
        elif line and not line.startswith("#"):
            segments.append((clock, urljoin(base, line), part, init))
            clock, part = clock + length, None
    if "#EXT-X-ENDLIST" not in text:
        raise FrameError("Live streams are not supported. Try again when the video has ended.")
    if not clock:
        raise FrameError("The video playlist has no segments.")
    return segments, clock


def select_times(request, duration):
    """Return the requested times in order, without duplicates."""
    times = request.get("timestamps")
    if times is None:
        start, end = request.get("start", 0), request.get("end", duration)
        if start >= duration or end > duration + END_TOLERANCE_S:
            raise FrameError(f"The interval is outside the video. It lasts {duration:.2f} seconds.")
        step = (min(end, duration) - start) / request["count"]
        # The middle of each part avoids the often black first and last frame.
        times = [start + step * (i + 0.5) for i in range(request["count"])]
    late = [t for t in times if t > duration + END_TOLERANCE_S]
    if late:
        raise FrameError(f"Timestamp {late[0]:g} is outside the video. It lasts {duration:.2f} seconds.")
    return sorted({min(t, duration) for t in times})


def shown_at(frames, times):
    """Yield the (time, frame) that is on screen at each of the ordered times."""
    times, shown = list(times), None
    for item in frames:
        while times and item[0] > times[0] + 0.001:
            yield shown or item
            times.pop(0)
        if not times:
            return
        shown = item
    if not shown:
        raise FrameError("The source did not return a readable video.")
    yield from (shown for _ in times)


def decode(container, origin=0.0):
    """Yield (time, frame), with the start of the container at origin."""
    stream = container.streams.video[0]
    first = float((stream.start_time or 0) * stream.time_base)
    for frame in container.decode(stream):
        if frame.time is not None:
            yield origin + frame.time - first, frame


def open_video(source, **options):
    container = av.open(source, **options)
    if not container.streams.video:
        raise FrameError("The URL has no video, only audio.")
    container.streams.video[0].codec_context.thread_count = 1
    return container


def frames_from_playlist(request, headers, missing):
    text = fetch(request["url"], headers).decode("utf-8", "replace")
    segments, duration = parse_playlist(text, request["url"])
    starts = [segment[0] for segment in segments]
    wanted = {}
    for time in select_times(request, duration):
        wanted.setdefault(bisect.bisect_right(starts, time) - 1, []).append(time)

    def download(index):
        _, url, part, init = segments[index]
        try:
            return (fetch(init[0], headers, init[1]) if init else b"") + fetch(url, headers, part)
        except FrameError as err:
            return err

    with ThreadPoolExecutor(len(wanted)) as pool:
        for (index, times), data in zip(wanted.items(), pool.map(download, wanted)):
            if isinstance(data, FrameError):
                missing.extend(times)
                if len(missing) == sum(map(len, wanted.values())):
                    raise data
                continue
            with open_video(io.BytesIO(data)) as container:
                for item in shown_at(decode(container, starts[index]), times):
                    yield duration, item


def frames_from_file(request, headers, missing):
    options = {
        "headers": "".join(f"{key}: {value}\r\n" for key, value in headers.items()),
        "protocol_whitelist": "http,https,tcp,tls,crypto",
    }
    with open_video(request["url"], options=options, timeout=FETCH_TIMEOUT_S) as container:
        if not container.duration:
            raise FrameError("The video has no known duration. Live streams are not supported.")
        duration = container.duration / av.time_base
        stream = container.streams.video[0]
        for time in select_times(request, duration):
            container.seek(int(time / stream.time_base) + (stream.start_time or 0), stream=stream)
            for item in shown_at(decode(container), [time]):
                yield duration, item


def to_jpeg(frame, max_height):
    scale = min(1, max_height / frame.height, MAX_WIDTH / frame.width)
    width, height = (max(2, int(side * scale) // 2 * 2) for side in (frame.width, frame.height))
    codec = av.CodecContext.create("mjpeg", "w")
    codec.width, codec.height, codec.pix_fmt, codec.time_base = width, height, "yuvj420p", Fraction(1, 25)
    codec.options = {"qmin": "4", "qmax": "4"}
    image = frame.reformat(width, height, "yuvj420p")
    image.pts = 0
    data = b"".join(bytes(packet) for packet in [*codec.encode(image), *codec.encode(None)])
    if len(data) > MAX_JPEG:
        raise FrameError("A frame is too large. Use a lower max_height.")
    return {"width": width, "height": height, "jpeg": base64.b64encode(data).decode()}


def extract(request):
    headers = {k: v for k, v in request.get("headers", {}).items() if not re.search(r"[\r\n]", k + v)}
    read = frames_from_playlist if request.get("hls") else frames_from_file
    frames, missing, duration = {}, [], 0
    try:
        for duration, (time, frame) in read(request, headers, missing):
            time = round(max(time, 0), 3)
            if time not in frames:
                frames[time] = {"timestampSec": time, **to_jpeg(frame, request["maxHeight"])}
    except (av.error.HTTPClientError, av.error.HTTPError):
        raise FrameError("The source refused the video data. Try again later.") from None
    except (av.error.FFmpegError, OSError, ValueError):
        # These messages can contain the signed media URL.
        raise FrameError("The source did not return a readable video.") from None
    return {
        "durationSec": round(duration, 3),
        "frames": [frames[time] for time in sorted(frames)],
        "missingSec": [round(time, 3) for time in missing],
    }


if __name__ == "__main__":
    try:
        result = extract(json.load(sys.stdin))
    except FrameError as err:
        result = {"error": str(err)}
    json.dump(result, sys.stdout)
