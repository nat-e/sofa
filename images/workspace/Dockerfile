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

FROM debian:trixie-slim AS tmux
RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    autoconf automake bison build-essential libevent-dev libncurses-dev libpng-dev libutf8proc-dev \
    pkg-config
# Not released yet: shows images, and sets the colors of panes
ADD https://github.com/tmux/tmux.git#ce276a1d26271725d8164967cccba4ed11fe2bec /tmux
WORKDIR /tmux
# Without libpng, configure would leave out images without failing
RUN sh autogen.sh \
  && ./configure --prefix=/usr/local --sysconfdir=/etc --enable-images --enable-utf8proc --disable-debug \
  && grep -q -- '-DHAVE_LIBPNG=1' Makefile \
  && make -j"$(nproc)" install

FROM debian:trixie-slim
# The second list is what tmux needs, and the third what headless Chrome does. Projects install Chrome
# itself. The host keys that openssh-server makes would be the same in every workspace
RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    build-essential ca-certificates curl fd-find git less libssl-dev ncurses-term openssh-client \
    openssh-server pkg-config postgresql-client procps python3 ripgrep tini unzip xz-utils zsh \
    libevent-core-2.1-7t64 libpng16-16t64 libutf8proc3 \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcairo2 libcups2t64 libdrm2 libgbm1 \
    libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/* /etc/ssh/ssh_host_* \
  && ln -s /usr/bin/fdfind /usr/local/bin/fd

# From their releases, as Debian has no recent ones
ADD --checksum=sha256:76a64c047e63e296c7dc193ec56918dd852b6da8f1dbeeab5e60eb1faed01b7f \
  https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.deb /tmp/gh.deb
# As /usr/bin/gh, which the gh of /opt/sofa runs
RUN dpkg --install /tmp/gh.deb && rm /tmp/gh.deb
ADD --checksum=sha256:a893a2fe6f59886986587b6aaa982cd0d7f978eba68b30a5e0959ad564183438 --chmod=755 \
  https://github.com/jdx/mise/releases/download/v2026.12.18/mise-v2026.12.18-linux-x64 \
  /usr/local/bin/mise
COPY --from=tmux /usr/local/bin/tmux /usr/local/bin/tmux
COPY --from=node /usr/local/bin /usr/local/bin
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules

# The workspace's volume is mounted at /workspace. sshd needs the other folders, and an account that is
# not locked. Baked in, as it refuses keys in folders that others can write to, like /tmp
RUN groupadd --gid 1000 sofa \
  && useradd --uid 1000 --gid sofa --shell /usr/bin/zsh --home-dir /workspace/home --no-create-home \
    --password '*' sofa \
  && install --directory --owner=sofa --group=sofa /workspace /workspace/home /workspace/repos \
  && install --directory --mode=0755 /run/sshd \
  && install --directory --owner=sofa --group=sofa --mode=0700 /var/lib/sofa-sshd
COPY --from=pod /app/packages/pod/dist /opt/sofa
# /opt/sofa's commands run this Node, whichever one a project puts first in the PATH
RUN ln -s /usr/local/bin/node /usr/bin/node \
  && ln -s /opt/sofa/sofa-gh.mjs /usr/local/bin/gh

# Not in the home, whose files are the user's. The author is for workspaces without a user
COPY <<EOF /etc/gitconfig
[user]
	name = Sofa
	email = sofa@k-labs.io
[include]
	path = ~/.config/sofa/gitconfig
[credential "https://github.com"]
	helper =
	helper = /opt/sofa/sofa-git-credential.mjs
	useHttpPath = true
[url "https://github.com/"]
	insteadOf = git@github.com:
	insteadOf = ssh://git@github.com/
EOF

COPY images/workspace/tmux.conf /etc/tmux.conf
RUN --mount=type=bind,source=images/workspace/zshrc,target=/tmp/zshrc \
  cat /tmp/zshrc >>/etc/zsh/zshrc
# mise would also put its shims in the PATH of zsh: those of all installed tools, which the prepared copy
# has for all users
COPY <<EOF /etc/mise/config.toml
[settings]
activate_shims = false
EOF

# tmux needs it to draw more than ASCII
ENV LANG=C.UTF-8
WORKDIR /workspace
ENTRYPOINT ["tini", "--", "node", "/opt/sofa/boot.js"]

# The rest comes last, so that an update of Pi or its extensions only changes these layers. First, Pi
# and its npm packages: workspaces link their ~/.pi/agent/npm to /opt/pi/npm
COPY images/workspace/pi.json /opt/pi/pi.json
RUN <<EOF
set -eu
field() { node --print "require('/opt/pi/pi.json').$1"; }
version=$(field piVersion)
packages=$(field 'npmPackages.join(" ")')
npm install --global --no-fund --no-audit "@earendil-works/pi-coding-agent@$version"
for package in $packages; do
  pi --agent-dir /opt/pi install "$package"
done
# Each workspace has its own settings, and could not write to root's cache of compiled code
rm -rf /opt/pi/settings.json /root/.npm /tmp/node-compile-cache
chmod -R a+rX /opt/pi
EOF

# The extensions of nat-e/pi-extensions at a commit, which workspace-image.yml sets to the latest one
ARG PI_EXTENSIONS_SHA
RUN --mount=type=bind,source=images/workspace/install-pi-extensions.ts,target=/tmp/install-pi-extensions.ts \
  node /tmp/install-pi-extensions.ts "$PI_EXTENSIONS_SHA" \
  && rm -rf /root/.npm /tmp/node-compile-cache \
  && chmod -R a+rX /opt/pi/pi-extensions /opt/pi/packages.json
USER 1000:1000
