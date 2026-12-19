FROM python:3.12-slim

RUN pip install --no-cache-dir "yt-dlp==2026.12.12"

WORKDIR /app
COPY container/server.py /app/server.py

EXPOSE 8080
CMD ["python3", "/app/server.py"]
