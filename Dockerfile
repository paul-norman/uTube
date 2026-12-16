# μTube: one self-contained binary on a minimal base image (glibc + CA certificates, no shell).
#   docker build -t utube .
#   docker run -d -p 8095:8095 -v utube-data:/data --name utube utube
# Docker Hub's images come through Google's copy of it, which needs no Docker Hub login: Docker Hub has refused
# GitHub's runners ("too many failed login attempts") and stopped releases.
FROM mirror.gcr.io/oven/bun:1.4 AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
ARG TARGETARCH
RUN bun run release "linux-$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64)" \
 && cp dist/utube-linux-* /utube \
 && mkdir -p /data

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /utube /utube
COPY --from=build --chown=nonroot:nonroot /data /data
ENV UTUBE_HOST=0.0.0.0 \
    UTUBE_PORT=8095 \
    UTUBE_DATA_DIR=/data
VOLUME /data
EXPOSE 8095
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s CMD ["/utube", "--healthcheck"]
ENTRYPOINT ["/utube"]
