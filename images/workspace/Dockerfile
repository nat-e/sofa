# syntax=docker/dockerfile:1
# The container of a workspace, where Pi and a project's own commands run. Public, so without secrets
# and without anything of a project. Build it from the repository's root, for linux/amd64.

FROM node:26.15.1-trixie-slim AS node

FROM node AS pod
RUN npm install --global pnpm@11.12.0
WORKDIR /app
# Only the manifests, so code changes don't reinstall the dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contract/package.json packages/contract/
COPY packages/pod/package.json packages/pod/
RUN pnpm install --frozen-lockfile --filter @sofa/pod...
COPY tsconfig.base.json ./
COPY packages packages
RUN pnpm --filter @sofa/pod build

FROM debian:trixie-slim
# The second list is what headless Chrome needs. Projects install Chrome itself
RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    build-essential ca-certificates curl fd-find git less libssl-dev openssh-client pkg-config \
    postgresql-client procps python3 ripgrep tini tmux unzip xz-utils \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcairo2 libcups2t64 libdrm2 libgbm1 \
    libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/* \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd

# From their releases, as Debian has no recent ones
ADD --checksum=sha256:76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f \
  https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.deb /tmp/gh.deb
# As /usr/bin/gh, which the gh of /opt/sofa runs
RUN dpkg --install /tmp/gh.deb && rm /tmp/gh.deb
ADD --checksum=sha256:a893a2fe6f59886986587b6aaa982cd0d7f978eba68b30a5e0959ad564183438 --chmod=755 \
  https://github.com/jdx/mise/releases/download/v2026.12.18/mise-v2026.12.18-linux-x64 \
  /usr/local/bin/mise
ADD --checksum=sha256:939c4014ba174d7cc8af9080d6f140746454775605fab551badf2877fc09e98a --chmod=755 \
  https://github.com/twpayne/chezmoi/releases/download/v2.75.0/chezmoi-linux-amd64 \
  /usr/local/bin/chezmoi
COPY --from=node /usr/local/bin /usr/local/bin
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules

# The workspace's volume is mounted there
RUN groupadd --gid 1000 sofa \
  && useradd --uid 1000 --gid sofa --shell /bin/bash --home-dir /workspace/home --no-create-home sofa \
  && install --directory --owner=sofa --group=sofa /workspace /workspace/home /workspace/repos
COPY --from=pod /app/packages/pod/dist /opt/sofa
# /opt/sofa's commands run this Node, whichever one a project puts first in the PATH
RUN ln -s /usr/local/bin/node /usr/bin/node \
  && ln -s /opt/sofa/sofa-gh.mjs /usr/local/bin/gh

# Not in the home, where the dotfiles replace .gitconfig. Its user is for those without dotfiles
COPY <<EOF /etc/gitconfig
[user]
	name = Sofa
	email = sofa@k-labs.io
[credential "https://github.com"]
	helper =
	helper = /opt/sofa/sofa-git-credential.mjs
	useHttpPath = true
[url "https://github.com/"]
	insteadOf = git@github.com:
	insteadOf = ssh://git@github.com/
EOF

# tmux needs it to draw more than ASCII
ENV LANG=C.UTF-8
WORKDIR /workspace
ENTRYPOINT ["tini", "--", "node", "/opt/sofa/boot.js"]

# Comes last, so that an update of Pi only changes this layer
ARG PI_VERSION=1.11.0
RUN npm install --global --no-fund --no-audit "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && rm -rf /root/.npm
USER 1000:1000
