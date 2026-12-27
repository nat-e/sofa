# syntax=docker/dockerfile:1
# The gateway of Simlock, which the Mac that lends phones connects to, and through which `sofa-api`
# borrows them. Build it from the repository's root.

FROM node:26.15.1-trixie-slim
COPY images/simlock/versions.json /etc/simlock/versions.json
RUN apt-get update \
  && apt-get install --yes --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/* \
  && npm install --global --ignore-scripts "simlock@$(node -p 'require("/etc/simlock/versions.json").simlock')" \
  && npm cache clean --force \
  && install --directory --owner 1000 --group 1000 --mode 0700 /data
COPY images/simlock/config.json /etc/simlock/config.json
COPY images/simlock/simlock-gateway /usr/local/bin/

# Its keys and what it knows of the leases, on a volume
ENV SIMLOCK_HOME=/data
ENV HOME=/tmp
USER 1000:1000
EXPOSE 4700
# Also stops what copies the log
ENTRYPOINT ["tini", "-g", "--", "/usr/local/bin/simlock-gateway"]
