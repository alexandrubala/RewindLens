# syntax=docker/dockerfile:1
# The machine image for applications on the `http-postgres` adapter: official PostgreSQL, the Node binary of the official
# Node image, and the `pg` driver. Nothing of RewindLens or of an application is in it: both come in as the machine's own
# command, so a change to either needs no new image.
#
# Both bases are Docker Official Images on the same Alpine release, taken from AWS's public mirror and held by digest.
FROM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS node

FROM --platform=$BUILDPLATFORM public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS added
WORKDIR /added/opt/rewind
COPY --chmod=644 package.json package-lock.json ./
# Plain JavaScript, and no package may run a script. The lock file holds a digest for every one of them.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier && rm package-lock.json node_modules/.package-lock.json
# Of the machine's platform, and not of the one that builds. It is only copied here, and never run.
COPY --from=node /usr/local/bin/node /added/usr/local/bin/node
# No time of a build in it, so that the same files give the same image again.
RUN find /added -exec touch -h -d @0 {} +

FROM public.ecr.aws/docker/library/postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325
# The libraries Node needs, libstdc++ and libgcc, are in the PostgreSQL image already.
COPY --from=added /added/ /
# Neither PostgreSQL nor anything else in here runs as root.
USER postgres
WORKDIR /var/lib/postgresql
ENTRYPOINT []
CMD ["node", "--version"]
