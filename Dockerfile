# Runs on any Docker host that supplies $PORT: Render, Cloud Run, Fly.io,
# Hugging Face Spaces (PRO), or locally.
FROM python:3.11-slim

WORKDIR /app

# Install dependencies first so layer caching survives source edits.
COPY requirements-web.txt .
RUN pip install --no-cache-dir -r requirements-web.txt

# Only config.py is needed at runtime — the web app never imports
# extractor.py, which would pull in transformers/torch.
COPY config.py ./
COPY green_tower_office_building_hackathon_dataset.json ./
COPY web/ ./web/

# The platform supplies $PORT (Render, Cloud Run, Fly); 7860 is the default
# for Hugging Face Spaces and for running the image locally.
ENV PORT=7860
EXPOSE 7860

CMD ["sh", "-c", "uvicorn web.server:app --host 0.0.0.0 --port ${PORT:-7860}"]
