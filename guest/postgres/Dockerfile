# The machine image for applications on the `http-postgres` adapter: official PostgreSQL, the Node binary of the official
# Node image, and the `pg` driver. Nothing of RewindLens or of an application is in it: both come in as the machine's own
# command, so a change to either needs no new image.
#
# Both bases are Docker Official Images on the same Alpine release, taken from AWS's public mirror and held by digest. The
# packages that Alpine has fixed since then come from Alpine's own server. Each is held by its SHA-256, and `apk` checks
# Alpine's signature on it besides. When Alpine replaces one, the old file goes away and this build stops. Then take the new
# version and its digests, build, and scan again: see guides/postgres-guest.md.
FROM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS node

FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS added
WORKDIR /added/opt/rewind
COPY --chmod=644 package.json package-lock.json ./
# Plain JavaScript, and no package may run a script. The lock file holds a digest for every one of them.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier && rm package-lock.json node_modules/.package-lock.json
# Of the machine's platform, and not of the one that builds. It is only copied here, and never run.
COPY --from=node /usr/local/bin/node /added/usr/local/bin/node

FROM scratch AS fixed-amd64
ADD --checksum=sha256:c052b732278c0ddae64ae49c1e1c0c0243a2657402a3dbd2028d6e75f24b1c8b https://cdn.alpinelinux.org/v3.25/main/x86_64/busybox-1.38.0-r13.apk /
ADD --checksum=sha256:dff14c9e59422138bc9317b8a6eedaf23aae8ed05b82b02a7d3a1dbf12cad7a4 https://cdn.alpinelinux.org/v3.25/main/x86_64/busybox-binsh-1.38.0-r13.apk /
ADD --checksum=sha256:983c76541fd9f466a2c37685e3b0c6214c5646284cfbfcb66a02e149ea87875b https://cdn.alpinelinux.org/v3.25/main/x86_64/krb5-libs-1.22.5-r0.apk /
ADD --checksum=sha256:5933ae84f4ad0d1e60752ff39a8016e4a649f0e6817f3cb712f82234a7e97b0f https://cdn.alpinelinux.org/v3.25/main/x86_64/ssl_client-1.38.0-r13.apk /

FROM scratch AS fixed-arm64
ADD --checksum=sha256:ddae26ba793cbfcea0a9617e116537aa0d79c297b87cf3a9bdf4c56a89e2ff8e https://cdn.alpinelinux.org/v3.25/main/aarch64/busybox-1.38.0-r13.apk /
ADD --checksum=sha256:834184c1dce3e3d47b2b3e3ef7fd81159be0da50f5c97ce4e0991bfe000d4e3a https://cdn.alpinelinux.org/v3.25/main/aarch64/busybox-binsh-1.38.0-r13.apk /
ADD --checksum=sha256:cd05d0c7b30814471f604e57a1beeec1a15a6021e078e670d30aef75550b340f https://cdn.alpinelinux.org/v3.25/main/aarch64/krb5-libs-1.22.5-r0.apk /
ADD --checksum=sha256:aa4b0ca60a286aec057f73f7a3d3078bb352ef3892d64c9e7f7236fccd6e7de7 https://cdn.alpinelinux.org/v3.25/main/aarch64/ssl_client-1.38.0-r13.apk /

ARG TARGETARCH
FROM fixed-${TARGETARCH} AS fixed

FROM public.ecr.aws/docker/library/postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 AS whole
COPY --from=fixed / /tmp/fixed/
# The libraries Node needs, libstdc++ and libgcc, are in the PostgreSQL image already.
COPY --from=added /added/ /
# With no network: all it installs is what was checked above. Then the vendor's way in goes, with the `gosu` that only that
# used. Nothing here starts through it. The two users are the agent's and the application's. PostgreSQL has its own already.
RUN --network=none set -eu; \
    apk add --no-network --no-cache --repositories-file /dev/null /tmp/fixed/*.apk; \
    rm -r /tmp/fixed /docker-entrypoint-initdb.d; \
    rm /usr/local/bin/gosu /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-ensure-initdb.sh /usr/local/bin/docker-enforce-initdb.sh; \
    printf 'rewind:x:901:901::/var/empty:/sbin/nologin\nrewind-app:x:902:902::/var/empty:/sbin/nologin\n' >> /etc/passwd; \
    printf 'rewind:x:901:\nrewind-app:x:902:\n' >> /etc/group; \
    printf 'rewind:!::0:::::\nrewind-app:!::0:::::\n' >> /etc/shadow; \
    chmod go-w /run/postgresql /var/lib/postgresql /var/lib/postgresql/data; \
    test -z "$(find / -xdev -type f -perm /6000)"
# Nothing in it says on which day it was built: not the user that BusyBox adds, and no file's time. What is newer than the
# bases was made just now.
RUN --network=none set -eu; \
    sed -i 's/^klogd:!:[0-9]*:/klogd:!::/' /etc/shadow; \
    rm -f /var/log/apk.log; \
    touch -d '2026-12-18 00:00:00' /tmp/then; \
    find / -xdev -newer /tmp/then ! -path /tmp/then ! -path /proc ! -path /sys ! -path /dev ! -path /etc/hosts ! -path /etc/resolv.conf -exec touch -h -d @0 {} +; \
    rm /tmp/then; \
    touch -d @0 /tmp

# One layer, so that what was removed or replaced is not in the image at all, not even under another layer.
FROM scratch
COPY --from=whole / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=en_US.utf8
# No USER: a machine's command starts as root here. The agent needs that to give PostgreSQL and the application each a user
# of its own, and then gives it up. See SECURITY.md.
WORKDIR /
CMD ["node", "--version"]
