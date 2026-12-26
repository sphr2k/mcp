FROM python:3.15-alpine@sha256:13776e2caf0d34b5e76aedb7cec8682d4912b694e2cfda15ec7391124c1d211b

RUN apk add --no-cache --upgrade busybox=1.38.0-r13 busybox-binsh=1.38.0-r13 ssl_client=1.38.0-r13 sqlite-libs=3.54.1-r1

COPY container/requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/venv && /opt/venv/bin/pip install --no-cache-dir --require-hashes -r /tmp/requirements.txt
ENV PATH="/opt/venv/bin:$PATH"
# The Worker intercepts all traffic of the container. Cloudflare creates this CA when it starts.
ENV SSL_CERT_FILE=/etc/cloudflare/certs/cloudflare-containers-ca.crt

WORKDIR /app
COPY container/server.py /app/server.py
COPY container/frames.py /app/frames.py
COPY container/smoke.py /app/smoke.py

EXPOSE 8080
CMD ["python3", "/app/server.py"]
