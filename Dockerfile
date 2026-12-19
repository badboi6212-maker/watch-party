# Stage build (Python stdlib only, nothing to pip install)
FROM python:3.12-slim

WORKDIR /app

COPY server.py ./
COPY public ./public

RUN mkdir -p uploads

ENV PORT=8000
ENV PYTHONUNBUFFERED=1
EXPOSE 8000

CMD ["python", "server.py"]
