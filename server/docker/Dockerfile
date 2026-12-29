# The server in a container, see README.md of the server, "In Docker". From the top of the repository:
#   docker build -f server/docker/Dockerfile -t ledgewick-server .
# No models, no Ollama and no libraries of NVIDIA inside: the first start downloads what the person needs into the volume /data.
FROM ubuntu:24.04 AS libraries
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates python3.12 python3-pip > /dev/null
# The same version as in install.sh
RUN pip install -q --break-system-packages --no-cache-dir uv==0.14.0
COPY server/pyproject.toml server/uv.lock /build/server/
COPY server/libraries.sh /build/server/
RUN UV_NO_CACHE=1 UV_PYTHON_PREFERENCE=only-system sh /build/server/libraries.sh /opt/venv

FROM ubuntu:24.04
RUN apt-get update -qq \
  && apt-get install -y -qq --no-install-recommends ca-certificates curl libgomp1 openssl python3.12 rsync tzdata > /dev/null \
  && rm -rf /var/lib/apt/lists/*
COPY --from=libraries /opt/venv /opt/venv
COPY README.md LICENSE /app/
COPY catalog /app/catalog
COPY packs /app/packs
COPY shared /app/shared
COPY server /app/server
COPY --chmod=755 server/docker/start.sh /usr/local/bin/start-ledgewick
# The server must not have the rights of root. Its nightly copies of the memory go into the same volume
RUN useradd --create-home --uid 10001 --user-group ledgewick \
  && install -d -o ledgewick -g ledgewick -m 700 /data /data/companion /data/companion/server /data/copies \
  && ln -s /data/copies /var/backups/ledgewick
ENV PATH=/opt/venv/bin:$PATH \
  LEDGEWICK_DOCKER=1 \
  PYTHONUTF8=1 \
  PYTHONDONTWRITEBYTECODE=1 \
  LD_LIBRARY_PATH=/data/companion/server/cache/nvidia-libraries/nvidia/cublas/lib:/data/companion/server/cache/nvidia-libraries/nvidia/cudnn/lib \
  XDG_CACHE_HOME=/data/companion/server/cache/xdg \
  CUDA_CACHE_PATH=/data/companion/server/cache/nv
USER ledgewick
WORKDIR /data/companion/server
VOLUME /data
EXPOSE 12393
# Any answer means that it works: without the key of the app it refuses
HEALTHCHECK --interval=30s --timeout=10s --start-period=30m --start-interval=5s \
  CMD curl -sk -o /dev/null https://127.0.0.1:12393/setup || curl -s -o /dev/null http://127.0.0.1:12393/setup
CMD ["start-ledgewick"]
